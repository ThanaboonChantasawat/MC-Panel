import yauzl, { type Entry, type ZipFile } from 'yauzl'

/** Reads a few small text files out of a zip. Files that are missing or larger than the limit are left out */
export function readZipTexts(file: string, wanted: string[], limit = 512 * 1024): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error || !zip) return reject(error)
      const found = new Map<string, string>()
      // Wait until the file is really closed, because Windows cannot rename a file that is open
      const end = (e?: Error) => {
        zip.once('close', () => (e ? reject(e) : resolve(found)))
        zip.close()
      }
      zip.once('error', end)
      zip.once('end', () => end())
      zip.on('entry', (entry: Entry) => {
        if (!wanted.includes(entry.fileName) || entry.uncompressedSize > limit) return zip.readEntry()
        readText(zip, entry).then((text) => {
          found.set(entry.fileName, text)
          zip.readEntry()
        }, end)
      })
      zip.readEntry()
    })
  })
}

function readText(zip: ZipFile, entry: Entry): Promise<string> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) return reject(error)
      const parts: Buffer[] = []
      stream.on('data', (c: Buffer) => parts.push(c))
      stream.on('error', reject)
      stream.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
    })
  })
}
