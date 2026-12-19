// Reads a ZIP file in the browser without loading it all into memory:
// list entries from the central directory, then inflate only the PDFs chosen.
// Uses the browser's built-in DecompressionStream ("deflate-raw"); no library.

const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);

export class ZipError extends Error {}

// Returns [{ name, path, size, csize, method, offset, isPdf, skipReason }]
export async function listZip(file) {
  const tailLen = Math.min(file.size, 65557);
  if (file.size < 22) throw new ZipError("This file is too small to be a ZIP archive.");
  const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new ZipError("This doesn't look like a ZIP archive (no directory found).");
  const count = u16(tail, eocd + 10);
  const cdSize = u32(tail, eocd + 12);
  const cdOff = u32(tail, eocd + 16);
  if (cdOff === 0xffffffff || count === 0xffff) throw new ZipError("This ZIP uses the ZIP64 format, which isn't supported. Unzip it and add the PDFs directly.");
  if (cdOff + cdSize > file.size) throw new ZipError("The ZIP archive is damaged or incomplete.");
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const out = [];
  let p = 0;
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.byteLength || u32(cd, p) !== 0x02014b50) throw new ZipError("The ZIP archive's directory is damaged.");
    const flags = u16(cd, p + 8), method = u16(cd, p + 10);
    const csize = u32(cd, p + 20), size = u32(cd, p + 24);
    const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32);
    const offset = u32(cd, p + 42);
    const path = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nl));
    p += 46 + nl + xl + cl;
    if (path.endsWith("/")) continue; // folder
    const name = path.split("/").pop();
    let skipReason = null;
    if (/(^|\/)__MACOSX\//.test(path) || name.startsWith("._") || name === ".DS_Store") skipReason = "macOS metadata";
    else if (name.startsWith(".")) skipReason = "hidden file";
    else if (!/\.pdf$/i.test(name)) skipReason = "not a PDF";
    else if (flags & 1) skipReason = "encrypted";
    else if (method !== 0 && method !== 8) skipReason = "unsupported compression";
    else if (offset + csize > file.size) skipReason = "damaged entry";
    out.push({ name, path, size, csize, method, offset, isPdf: !skipReason, skipReason });
  }
  return out;
}

// Extract one entry as a Blob; checks the PDF header and the CRC-free size.
export async function readEntry(file, entry) {
  const head = new DataView(await file.slice(entry.offset, entry.offset + 30).arrayBuffer());
  if (u32(head, 0) !== 0x04034b50) throw new ZipError(`“${entry.name}” is damaged inside the ZIP.`);
  const start = entry.offset + 30 + u16(head, 26) + u16(head, 28);
  const raw = file.slice(start, start + entry.csize);
  let blob;
  if (entry.method === 0) blob = raw;
  else {
    if (typeof DecompressionStream === "undefined") throw new ZipError("This browser can't unpack ZIP files. Unzip it on your device and add the PDFs instead.");
    blob = await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
  }
  if (blob.size !== entry.size) throw new ZipError(`“${entry.name}” didn't unpack completely.`);
  const magic = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
  if (String.fromCharCode(...magic) !== "%PDF-") throw new ZipError(`“${entry.name}” isn't a valid PDF.`);
  return new File([blob], entry.name, { type: "application/pdf" });
}

export async function sha256(blob) {
  const buf = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
