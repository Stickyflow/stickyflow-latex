// Writes a folder as a zip file with Node alone, the same on every system: each file deflated, names in UTF-8, under an optional
// folder name at the root of the zip. Every folder gets an entry of its own before its files, as zip and bsdtar write them. Without
// those entries `file`, which CTAN runs on each upload, takes the zip for a Microsoft Office document.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

// The folders and files below a folder, in order, each folder before what it holds.
function entriesOf(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? [{ path, folder: true }, ...entriesOf(path)] : [{ path, folder: false }]
    })
}

// The time of the zip in the format of MS-DOS, which every zip reader reads.
function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

export function zipFolder(dir, out, root = '') {
  const { time, day } = dosTime(new Date())
  const entries = entriesOf(dir).map(({ path, folder }) => ({
    name: (root ? `${root}/` : '') + relative(dir, path).split(sep).join('/') + (folder ? '/' : ''),
    path,
    folder,
  }))
  if (root) entries.unshift({ name: `${root}/`, path: dir, folder: true })
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    // A folder is stored empty; a file is deflated.
    const data = entry.folder ? Buffer.alloc(0) : readFileSync(entry.path)
    const packed = entry.folder ? data : deflateRawSync(data, { level: 9 })
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(entry.folder ? 10 : 20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(entry.folder ? 0 : 8, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(day, 12)
    header.writeUInt32LE(entry.folder ? 0 : crc32(data), 14)
    header.writeUInt32LE(packed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    header.copy(central, 6, 4, 30)
    // The attribute of a folder in MS-DOS.
    central.writeUInt32LE(entry.folder ? 0x10 : 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(header, name, packed)
    centrals.push(central, name)
    offset += header.length + name.length + packed.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  writeFileSync(out, Buffer.concat([...locals, directory, end]))
  try {
    checkZip(out, entries.map((entry) => entry.name))
  } catch (error) {
    rmSync(out, { force: true })
    throw error
  }
}

// Reads a written zip back before it is handed on: every entry of its directory is there, in order, and every file unpacks to its
// checksum. Where `file` is installed, it has to call it a zip, as it does for CTAN. Throws on the first fault.
export function checkZip(path, names) {
  const zip = readFileSync(path)
  if (zip.readUInt32LE(0) !== 0x04034b50) throw new Error(`${path} does not begin as a zip`)
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error(`${path} has no end of its directory`)
  const count = zip.readUInt16LE(end + 10)
  if (count !== names.length) throw new Error(`${path} lists ${count} entries instead of ${names.length}`)
  let at = zip.readUInt32LE(end + 16)
  for (const expected of names) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error(`${path}: the directory breaks off before ${expected}`)
    const method = zip.readUInt16LE(at + 10)
    const sum = zip.readUInt32LE(at + 16)
    const packed = zip.readUInt32LE(at + 20)
    const size = zip.readUInt32LE(at + 24)
    const nameLength = zip.readUInt16LE(at + 28)
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength)
    if (name !== expected) throw new Error(`${path} holds ${name} where ${expected} belongs`)
    const local = zip.readUInt32LE(at + 42)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const raw = zip.subarray(start, start + packed)
    const data = method === 8 ? inflateRawSync(raw) : raw
    if (data.length !== size || crc32(data) !== sum) throw new Error(`${path}: ${name} does not unpack to what was packed`)
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  let kind = ''
  try {
    kind = execFileSync('file', ['-b', path], { encoding: 'utf8' })
  } catch {
    return
  }
  if (!/^Zip archive/i.test(kind)) throw new Error(`file calls ${path} "${kind.trim()}", not a zip`)
}
