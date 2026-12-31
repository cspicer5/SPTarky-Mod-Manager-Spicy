/**
 * Builds a minimal but genuine .NET assembly in memory, for tests.
 *
 * Prepatcher dependency checks read the AssemblyRef table out of real CLI metadata, so a test
 * needs a file that has one. Shipping third-party mod DLLs as fixtures is not an option, and
 * there is no compiler on a test machine to make our own — so this writes the bytes directly:
 * a PE32 image with one section holding a CLI header and an ECMA-335 metadata root, with the
 * Module, Assembly, AssemblyRef and ManifestResource tables populated.
 *
 * It is intentionally the smallest thing peMetadata.ts accepts, not a loadable assembly. A
 * ClassLayout table can be added because a wrong row size there once misaligned every table
 * above it, and a fixture that never contains one would never catch that again.
 */

const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
};
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0);
  return b;
};
const pad4 = (buf) => (buf.length % 4 ? Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4))]) : buf);

/**
 * @param {object} o
 * @param {string} o.name             the assembly's own name
 * @param {string[]} [o.refs]         assemblies it references, "Name" or "Name@5.0.1.0"
 * @param {string[]} [o.resources]    embedded resource names
 * @param {number} [o.classLayoutRows] ClassLayout rows to include (regression guard)
 * @param {boolean} [o.native]        no CLI header at all, like a native DLL
 * @param {boolean} [o.corruptTables] declare a table no reader knows, so the tables cannot be laid out
 * @param {string} [o.fileVersion]    [AssemblyFileVersion]
 * @param {{guid: string, name?: string, version?: string}[]} [o.plugins] [BepInPlugin] on the type
 * @param {{guid: string, flags?: number, version?: string}[]} [o.depends] [BepInDependency], in
 *        whichever of its two constructors fits what is given
 * @param {{guid: string, version?: string, sptVersion?: string, deps?: Record<string, string>, viaBaseClass?: boolean}} [o.serverMod]
 *        the type is an SPT server mod's metadata: IModMetadata (4.1 and later), or the 4.0 base
 *        class, with a constructor that fills it in the way the C# compiler writes it
 */
function buildAssembly({
  name,
  refs = [],
  resources = [],
  classLayoutRows = 0,
  native = false,
  corruptTables = false,
  fileVersion,
  plugins = [],
  depends = [],
  serverMod
}) {
  // --- heaps -----------------------------------------------------------------
  const strParts = [Buffer.from([0])];
  let strLen = 1;
  const str = (s) => {
    const idx = strLen;
    const b = Buffer.from(`${s}\0`, "utf8");
    strParts.push(b);
    strLen += b.length;
    return idx;
  };
  const moduleName = str(`${name}.dll`);
  const asmName = str(name);
  const refIdx = refs.map((r) => str(r.split("@")[0]));
  const refVersions = refs.map((r) => (r.split("@")[1] ?? "1.0.0.0").split(".").map(Number));
  const resIdx = resources.map((r) => str(r));

  // Length-prefixed heaps. ECMA-335 compresses the length; two bytes cover everything here.
  const sized = (data) =>
    Buffer.concat([data.length < 0x80 ? Buffer.from([data.length]) : Buffer.from([0x80 | (data.length >> 8), data.length & 0xff]), data]);
  const heap = () => {
    const chunks = [Buffer.from([0])];
    let length = 1;
    return {
      add(data) {
        const at = length;
        const chunk = sized(data);
        chunks.push(chunk);
        length += chunk.length;
        return at;
      },
      bytes: () => pad4(Buffer.concat(chunks))
    };
  };
  const blobs = heap();
  const userStrings = heap();

  // --- types, attributes and code ----------------------------------------------
  const typeRefs = [];
  const typeRef = (n) => typeRefs.push(str(n));
  const memberRefs = [];
  const memberRef = (parent, n, sig = [0x20, 0, 0x01]) =>
    memberRefs.push([(parent << 3) | 1, str(n), blobs.add(Buffer.from(sig))]);
  const attributes = [];
  const ON_TYPE = (1 << 5) | 3;
  const ON_ASSEMBLY = (1 << 5) | 14;
  const attribute = (target, ctor, ...args) =>
    attributes.push([target, (ctor << 3) | 3, blobs.add(Buffer.concat([u16(1), ...args, u16(0)]))]);
  const text = (s) => sized(Buffer.from(s, "utf8"));
  const STRING = 0x0e;

  if (fileVersion) {
    attribute(ON_ASSEMBLY, memberRef(typeRef("AssemblyFileVersionAttribute"), ".ctor", [0x20, 1, 1, STRING]), text(fileVersion));
  }
  if (plugins.length) {
    const ctor = memberRef(typeRef("BepInPlugin"), ".ctor", [0x20, 3, 1, STRING, STRING, STRING]);
    for (const x of plugins) attribute(ON_TYPE, ctor, text(x.guid), text(x.name ?? x.guid), text(x.version ?? "1.0.0"));
  }
  if (depends.length) {
    const type = typeRef("BepInDependency");
    const byVersion = memberRef(type, ".ctor", [0x20, 2, 1, STRING, STRING]);
    const byFlags = memberRef(type, ".ctor", [0x20, 2, 1, STRING, 0x11, 0x05]);
    for (const x of depends) {
      if (x.version) attribute(ON_TYPE, byVersion, text(x.guid), text(x.version));
      else attribute(ON_TYPE, byFlags, text(x.guid), u32(x.flags ?? 1));
    }
  }

  const fields = [];
  let il = Buffer.alloc(0);
  let baseType = 0;
  let interfaceRow = 0;
  if (serverMod) {
    if (serverMod.viaBaseClass) baseType = (typeRef("AbstractModMetadata") << 2) | 1;
    else interfaceRow = typeRef("IModMetadata");
    const wrap = memberRef(typeRef("Range"), ".ctor");
    const dictionary = typeRef("Dictionary`2");
    const create = memberRef(dictionary, ".ctor");
    const add = memberRef(dictionary, "Add");
    const token = (table, row) => u32(((table << 24) | row) >>> 0);
    const load = (s) => Buffer.concat([Buffer.from([0x72]), token(0x70, userStrings.add(Buffer.concat([Buffer.from(s, "utf16le"), Buffer.from([0])])))]);
    const store = (field) => Buffer.concat([Buffer.from([0x7d]), token(0x04, fields.push([str(`<${field}>k__BackingField`), blobs.add(Buffer.from([0x06, STRING]))]))]);
    const make = (ctor) => Buffer.concat([Buffer.from([0x73]), token(0x0a, ctor)]);
    const THIS = Buffer.from([0x02]);
    const code = [
      // An eight-byte constant whose bytes read as "store the pending string" to anything that
      // steps over it by the wrong length.
      Buffer.from([0x21, 0, 0, 0, 0, 0x72, 1, 0, 0]),
      Buffer.from([0x26]),
      THIS, load(serverMod.guid), store("ModGuid"),
      THIS, load(serverMod.version ?? "1.0.0"), make(wrap), store("Version"),
      ...(serverMod.sptVersion ? [THIS, load(serverMod.sptVersion), make(wrap), store("SptVersion")] : []),
      ...(serverMod.deps
        ? [
            THIS,
            make(create),
            ...Object.entries(serverMod.deps).flatMap(([g, range]) => [
              Buffer.from([0x25]), load(g), load(range), Buffer.from([0x16]), make(wrap),
              Buffer.from([0x6f]), token(0x0a, add)
            ]),
            store("ModDependencies")
          ]
        : []),
      Buffer.from([0x2a])
    ];
    const body = Buffer.concat(code);
    // Fat method header: flags and size, max stack, code size, no locals.
    il = pad4(Buffer.concat([u16(0x3003), u16(8), u32(body.length), u32(0), body]));
  }
  const hasType = plugins.length > 0 || depends.length > 0 || !!serverMod;
  const typeName = hasType ? str("Mod") : 0;
  const ctorName = serverMod ? str(".ctor") : 0;
  const ctorSig = serverMod ? blobs.add(Buffer.from([0x20, 0, 1])) : 0;

  const strings = pad4(Buffer.concat(strParts));
  const blob = blobs.bytes();
  const guid = Buffer.alloc(16, 0xab);
  const us = userStrings.bytes();

  // --- #~ ---------------------------------------------------------------------
  const present = [
    [0x00, 1],
    ...(typeRefs.length ? [[0x01, typeRefs.length]] : []),
    ...(hasType ? [[0x02, 1]] : []),
    ...(fields.length ? [[0x04, fields.length]] : []),
    ...(serverMod ? [[0x06, 1]] : []),
    ...(interfaceRow ? [[0x09, 1]] : []),
    ...(memberRefs.length ? [[0x0a, memberRefs.length]] : []),
    ...(attributes.length ? [[0x0c, attributes.length]] : []),
    ...(classLayoutRows ? [[0x0f, classLayoutRows]] : []),
    [0x20, 1],
    ...(refs.length ? [[0x23, refs.length]] : []),
    ...(resources.length ? [[0x28, resources.length]] : []),
    ...(corruptTables ? [[0x2d, 1]] : [])
  ];
  let lo = 0;
  let hi = 0;
  for (const [t] of present) {
    if (t < 32) lo |= 1 << t;
    else hi |= 1 << (t - 32);
  }
  const rows = [];
  // Module: Generation, Name, Mvid, EncId, EncBaseId
  rows.push(u16(0), u16(moduleName), u16(1), u16(0), u16(0));
  // TypeRef: ResolutionScope, Name, Namespace
  for (const n of typeRefs) rows.push(u16(0), u16(n), u16(0));
  // TypeDef: Flags, Name, Namespace, Extends, FieldList, MethodList
  if (hasType) rows.push(u32(0), u16(typeName), u16(0), u16(baseType), u16(1), u16(1));
  // Field: Flags, Name, Signature
  for (const [n, sig] of fields) rows.push(u16(0), u16(n), u16(sig));
  // MethodDef: RVA, ImplFlags, Flags, Name, Signature, ParamList. The code follows the CLI header.
  if (serverMod) rows.push(u32(0x2000 + 72), u16(0), u16(0), u16(ctorName), u16(ctorSig), u16(1));
  // InterfaceImpl: Class, Interface
  if (interfaceRow) rows.push(u16(1), u16((interfaceRow << 2) | 1));
  // MemberRef: Class, Name, Signature
  for (const m of memberRefs) rows.push(...m.map(u16));
  // CustomAttribute: Parent, Type, Value
  for (const a of attributes) rows.push(...a.map(u16));
  // ClassLayout: PackingSize (2), ClassSize (4), Parent
  for (let i = 0; i < classLayoutRows; i++) rows.push(u16(1), u32(64), u16(1));
  // Assembly: HashAlgId, Major, Minor, Build, Revision, Flags, PublicKey, Name, Culture
  rows.push(u32(0x8004), u16(1), u16(2), u16(3), u16(4), u32(0), u16(0), u16(asmName), u16(0));
  // AssemblyRef: Major, Minor, Build, Revision, Flags, PublicKeyOrToken, Name, Culture, HashValue
  refIdx.forEach((idx, i) => rows.push(...[0, 1, 2, 3].map((n) => u16(refVersions[i][n] ?? 0)), u32(0), u16(0), u16(idx), u16(0), u16(0)));
  // ManifestResource: Offset, Flags, Name, Implementation (0 = this file)
  for (const idx of resIdx) rows.push(u32(0), u32(1), u16(idx), u16(0));
  if (corruptTables) rows.push(u32(0));

  const tilde = pad4(
    Buffer.concat([
      u32(0), // reserved
      Buffer.from([2, 0]), // major, minor
      Buffer.from([0]), // heap sizes: every index is 2 bytes
      Buffer.from([1]), // reserved
      u32(lo),
      u32(hi),
      u32(0),
      u32(0), // sorted
      ...present.map(([, n]) => u32(n)),
      ...rows
    ])
  );

  // --- metadata root ----------------------------------------------------------
  const version = Buffer.alloc(12);
  version.write("v4.0.30319");
  const streams = [
    ["#~", tilde],
    ["#Strings", strings],
    ["#US", us],
    ["#GUID", guid],
    ["#Blob", blob]
  ];
  const headerFixed = 4 + 2 + 2 + 4 + 4 + version.length + 2 + 2;
  const nameBytes = (n) => pad4(Buffer.from(`${n}\0`, "ascii"));
  const headersLen = streams.reduce((sum, [n]) => sum + 8 + nameBytes(n).length, 0);
  let offset = headerFixed + headersLen;
  const streamHeaders = [];
  for (const [n, data] of streams) {
    streamHeaders.push(u32(offset), u32(data.length), nameBytes(n));
    offset += data.length;
  }
  const metadata = Buffer.concat([
    Buffer.from("BSJB", "ascii"),
    u16(1),
    u16(1),
    u32(0),
    u32(version.length),
    version,
    u16(0),
    u16(streams.length),
    ...streamHeaders,
    ...streams.map(([, d]) => d)
  ]);

  // --- PE wrapper -------------------------------------------------------------
  const SECTION_RVA = 0x2000;
  const RAW_START = 0x200;
  const cli = Buffer.alloc(72);
  cli.writeUInt32LE(72, 0);
  cli.writeUInt16LE(2, 4);
  cli.writeUInt16LE(5, 6);
  cli.writeUInt32LE(SECTION_RVA + 72 + il.length, 8); // metadata RVA
  cli.writeUInt32LE(metadata.length, 12);
  cli.writeUInt32LE(1, 16); // ILONLY
  const raw = Buffer.concat([cli, il, metadata]);
  const rawPadded = Buffer.concat([raw, Buffer.alloc((0x200 - (raw.length % 0x200)) % 0x200)]);

  const headers = Buffer.alloc(RAW_START);
  headers.write("MZ", 0, "ascii");
  headers.writeUInt32LE(0x80, 0x3c);
  headers.write("PE\0\0", 0x80, "ascii");
  const coff = 0x84;
  headers.writeUInt16LE(0x14c, coff); // i386
  headers.writeUInt16LE(1, coff + 2); // one section
  headers.writeUInt16LE(224, coff + 16); // PE32 optional header size
  headers.writeUInt16LE(0x2102, coff + 18);
  const opt = coff + 20;
  headers.writeUInt16LE(0x10b, opt); // PE32
  if (!native) {
    headers.writeUInt32LE(SECTION_RVA, opt + 96 + 14 * 8); // CLI header directory
    headers.writeUInt32LE(72, opt + 96 + 14 * 8 + 4);
  }
  const sec = opt + 224;
  headers.write(".text", sec, "ascii");
  headers.writeUInt32LE(raw.length, sec + 8);
  headers.writeUInt32LE(SECTION_RVA, sec + 12);
  headers.writeUInt32LE(rawPadded.length, sec + 16);
  headers.writeUInt32LE(RAW_START, sec + 20);

  return Buffer.concat([headers, rawPadded]);
}

module.exports = { buildAssembly };
