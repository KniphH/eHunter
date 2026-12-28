/**
 * Minimal store-only (no compression) ZIP writer used by the gallery downloader.
 *
 * The downloader only archives already-compressed image files plus a small
 * metadata.json and always used fflate's zipSync with `{ level: 0 }`. Keeping a
 * dedicated STORE-only writer avoids shipping fflate's deflate/inflate engine in
 * the userscript while producing the same standard ZIP layout.
 */

const crcTable = new Int32Array(256)
for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    }
    crcTable[i] = c
}

function crc32(data: Uint8Array): number {
    let crc = -1
    for (let i = 0; i < data.length; i++) {
        crc = crcTable[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8)
    }
    return (~crc) >>> 0
}

export function encodeUtf8(text: string): Uint8Array {
    return new TextEncoder().encode(text)
}

export function createStoreZip(files: Record<string, Uint8Array>): Uint8Array {
    interface Entry {
        nameBytes: Uint8Array
        data: Uint8Array
        crc: number
        utf8: boolean
        offset: number
    }

    const entries: Entry[] = Object.keys(files).map((name) => {
        const nameBytes = encodeUtf8(name)
        const data = files[name]
        return {
            nameBytes,
            data,
            crc: crc32(data),
            utf8: nameBytes.length !== name.length,
            offset: 0,
        }
    })

    let localSize = 0
    let centralSize = 0
    for (const entry of entries) {
        entry.offset = localSize
        localSize += 30 + entry.nameBytes.length + entry.data.length
        centralSize += 46 + entry.nameBytes.length
    }

    const out = new Uint8Array(localSize + centralSize + 22)
    const view = new DataView(out.buffer)
    const now = new Date()
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()

    let localPos = 0
    let centralPos = localSize
    for (const entry of entries) {
        const flags = entry.utf8 ? 0x0800 : 0
        const nameLength = entry.nameBytes.length
        const size = entry.data.length

        // Local file header (30 bytes + name + data).
        view.setUint32(localPos, 0x04034B50, true)
        view.setUint16(localPos + 4, 20, true)
        view.setUint16(localPos + 6, flags, true)
        view.setUint16(localPos + 8, 0, true)
        view.setUint16(localPos + 10, dosTime, true)
        view.setUint16(localPos + 12, dosDate, true)
        view.setUint32(localPos + 14, entry.crc, true)
        view.setUint32(localPos + 18, size, true)
        view.setUint32(localPos + 22, size, true)
        view.setUint16(localPos + 26, nameLength, true)
        view.setUint16(localPos + 28, 0, true)
        out.set(entry.nameBytes, localPos + 30)
        out.set(entry.data, localPos + 30 + nameLength)

        // Central directory header (46 bytes + name).
        view.setUint32(centralPos, 0x02014B50, true)
        view.setUint16(centralPos + 4, 20, true)
        view.setUint16(centralPos + 6, 20, true)
        view.setUint16(centralPos + 8, flags, true)
        view.setUint16(centralPos + 10, 0, true)
        view.setUint16(centralPos + 12, dosTime, true)
        view.setUint16(centralPos + 14, dosDate, true)
        view.setUint32(centralPos + 16, entry.crc, true)
        view.setUint32(centralPos + 20, size, true)
        view.setUint32(centralPos + 24, size, true)
        view.setUint16(centralPos + 28, nameLength, true)
        view.setUint16(centralPos + 30, 0, true)
        view.setUint16(centralPos + 32, 0, true)
        view.setUint16(centralPos + 34, 0, true)
        view.setUint16(centralPos + 36, 0, true)
        view.setUint32(centralPos + 38, 0, true)
        view.setUint32(centralPos + 42, entry.offset, true)
        out.set(entry.nameBytes, centralPos + 46)

        localPos += 30 + nameLength + size
        centralPos += 46 + nameLength
    }

    // End of central directory record (22 bytes).
    view.setUint32(centralPos, 0x06054B50, true)
    view.setUint16(centralPos + 4, 0, true)
    view.setUint16(centralPos + 6, 0, true)
    view.setUint16(centralPos + 8, entries.length, true)
    view.setUint16(centralPos + 10, entries.length, true)
    view.setUint32(centralPos + 12, centralSize, true)
    view.setUint32(centralPos + 16, localSize, true)
    view.setUint16(centralPos + 20, 0, true)

    return out
}