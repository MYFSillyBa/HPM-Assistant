'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const addressLimit = 2 ** 32;

async function readHpmElf(file) {
    if (typeof file !== 'string' || !file.trim()) {
        throw new Error('请选择构建生成的 ELF 文件。');
    }
    const elf = path.resolve(file);
    const buffer = await fs.readFile(elf);
    const invalid = () => new Error(`无效或不完整的 HPM RV32 ELF：${elf}`);
    if (buffer.length < 52 || buffer.readUInt32LE(0) !== 0x464c457f || buffer[4] !== 1 || buffer[5] !== 1 ||
        buffer[6] !== 1 || ![2, 3].includes(buffer.readUInt16LE(16)) || buffer.readUInt16LE(18) !== 243) {
        throw invalid();
    }

    function withinFile(offset, size) {
        return offset >= 0 && size >= 0 && offset + size <= buffer.length;
    }

    function table(offset, entrySize, count, minimum, read) {
        if (count && (entrySize < minimum || !offset || !withinFile(offset, entrySize * count))) {
            throw invalid();
        }
        return Array.from({ length: count }, (_, index) => read(offset + entrySize * index));
    }

    function readSection(at) {
        return {
            nameOffset: buffer.readUInt32LE(at), type: buffer.readUInt32LE(at + 4), flags: buffer.readUInt32LE(at + 8),
            vma: buffer.readUInt32LE(at + 12), offset: buffer.readUInt32LE(at + 16), size: buffer.readUInt32LE(at + 20),
            link: buffer.readUInt32LE(at + 24), info: buffer.readUInt32LE(at + 28), entrySize: buffer.readUInt32LE(at + 36),
        };
    }

    const sectionOffset = buffer.readUInt32LE(32);
    const firstSection = sectionOffset && withinFile(sectionOffset, 40) ? readSection(sectionOffset) : undefined;
    const declaredSectionCount = buffer.readUInt16LE(48);
    const sectionCount = declaredSectionCount || firstSection?.size || 0;
    const declaredNames = buffer.readUInt16LE(50);
    const namesIndex = declaredNames === 0xffff ? firstSection?.link : declaredNames;
    const declaredProgramCount = buffer.readUInt16LE(44);
    const programCount = declaredProgramCount === 0xffff ? firstSection?.info : declaredProgramCount;
    if ((sectionOffset && !firstSection) || namesIndex === undefined || programCount === undefined) {
        throw invalid();
    }

    const segments = table(buffer.readUInt32LE(28), buffer.readUInt16LE(42), programCount, 32, at => ({
        type: buffer.readUInt32LE(at), offset: buffer.readUInt32LE(at + 4),
        vma: buffer.readUInt32LE(at + 8), lma: buffer.readUInt32LE(at + 12),
        fileSize: buffer.readUInt32LE(at + 16), size: buffer.readUInt32LE(at + 20),
        executable: Boolean(buffer.readUInt32LE(at + 24) & 1),
        writable: Boolean(buffer.readUInt32LE(at + 24) & 2),
    })).filter(segment => segment.type === 1 && segment.size);
    for (const segment of segments) {
        if ((segment.fileSize && !withinFile(segment.offset, segment.fileSize)) || segment.fileSize > segment.size ||
            segment.vma + segment.size > addressLimit || segment.lma + segment.fileSize > addressLimit) {
            throw invalid();
        }
    }
    const headers = table(sectionOffset, buffer.readUInt16LE(46), sectionCount, 40, readSection);
    if (namesIndex && !headers[namesIndex]) {
        throw invalid();
    }

    function readString(header, offset) {
        if (header?.type !== 3 || offset >= header.size || !withinFile(header.offset, header.size)) {
            return '';
        }
        const end = buffer.indexOf(0, header.offset + offset);
        return end < 0 || end >= header.offset + header.size ? '' : buffer.toString('utf8', header.offset + offset, end);
    }

    const sections = [];
    for (const header of headers) {
        if (!(header.flags & 2) || !header.size) {
            continue;
        }
        const reserved = header.type === 8;
        if (header.vma + header.size > addressLimit || (!reserved && !withinFile(header.offset, header.size))) {
            throw invalid();
        }
        const segment = !reserved && segments.find(segment => {
            const displacement = header.vma - segment.vma;
            return displacement >= 0 && displacement + header.size <= segment.fileSize && header.offset === segment.offset + displacement;
        });
        sections.push({
            name: readString(headers[namesIndex], header.nameOffset) || `ELF 区段 ${sections.length + 1}`,
            vma: header.vma, lma: segment ? segment.lma + header.vma - segment.vma : null, size: header.size,
            reserved, executable: Boolean(header.flags & 4), writable: Boolean(header.flags & 1),
            fileOffset: reserved ? undefined : header.offset,
        });
    }
    if (!headers.length) {
        for (const [index, { offset, vma, lma, size, fileSize, executable, writable }] of segments.entries()) {
            if (fileSize) sections.push({ name: `PT_LOAD ${index + 1}`, vma, lma, size: fileSize, reserved: false, executable, writable, fileOffset: offset });
            if (size > fileSize) sections.push({ name: `PT_LOAD ${index + 1} (NOBITS)`, vma: vma + fileSize, lma: null, size: size - fileSize, reserved: true, executable, writable });
        }
    }

    const symbols = new Map();
    for (const header of headers.filter(section => [2, 11].includes(section.type))) {
        if (header.entrySize < 16 || !withinFile(header.offset, header.size)) throw invalid();
        for (let at = header.offset; at + header.entrySize <= header.offset + header.size; at += header.entrySize) {
            const size = buffer.readUInt32LE(at + 8);
            const type = buffer[at + 12] & 15;
            const location = headers[buffer.readUInt16LE(at + 14)];
            if (![1, 2, 6].includes(type) || !size || !(location?.flags & 2)) continue;
            const name = readString(headers[header.link], buffer.readUInt32LE(at));
            if (!name) continue;
            const address = buffer.readUInt32LE(at + 4);
            const kind = type === 2 ? 'function' : 'variable';
            symbols.set(`${name}\0${address}\0${size}\0${kind}`, { name, address, size, kind });
        }
    }
    return { elf, sections, segments, symbols: [...symbols.values()], entry: buffer.readUInt32LE(24) };
}

module.exports = { readHpmElf };
