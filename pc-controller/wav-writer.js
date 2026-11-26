const fs = require('fs');
const path = require('path');

class WavWriter {
    /**
     * @param {string} filePath - Absolute path to target .wav file
     * @param {number} sampleRate - Default 16000 Hz
     * @param {number} numChannels - Default 1 (Mono)
     * @param {number} bitsPerSample - Default 16 bit
     */
    constructor(filePath, sampleRate = 16000, numChannels = 1, bitsPerSample = 16) {
        this.filePath = filePath;
        this.sampleRate = sampleRate;
        this.numChannels = numChannels;
        this.bitsPerSample = bitsPerSample;
        this.byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
        this.blockAlign = (numChannels * bitsPerSample) / 8;

        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        this.stream = fs.createWriteStream(filePath, { highWaterMark: 64 * 1024 });
        this.totalPcmBytes = 0;
        this.startTime = Date.now();
        this.isClosed = false;

        this.writeHeader();
    }

    writeHeader() {
        const header = Buffer.alloc(44);
        // 0..3: "RIFF"
        header.write('RIFF', 0);
        // 4..7: ChunkSize = 36 + Subchunk2Size (dummy 0 initially)
        header.writeUInt32LE(0, 4);
        // 8..11: "WAVE"
        header.write('WAVE', 8);
        // 12..15: "fmt "
        header.write('fmt ', 12);
        // 16..19: Subchunk1Size = 16 for PCM
        header.writeUInt32LE(16, 16);
        // 20..21: AudioFormat = 1 (PCM)
        header.writeUInt16LE(1, 20);
        // 22..23: NumChannels
        header.writeUInt16LE(this.numChannels, 22);
        // 24..27: SampleRate
        header.writeUInt32LE(this.sampleRate, 24);
        // 28..31: ByteRate
        header.writeUInt32LE(this.byteRate, 28);
        // 32..33: BlockAlign
        header.writeUInt16LE(this.blockAlign, 32);
        // 34..35: BitsPerSample
        header.writeUInt16LE(this.bitsPerSample, 34);
        // 36..39: "data"
        header.write('data', 36);
        // 40..43: Subchunk2Size (dummy 0 initially)
        header.writeUInt32LE(0, 40);

        this.stream.write(header);
    }

    addChunk(pcmBuffer) {
        if (this.isClosed || !pcmBuffer || pcmBuffer.length === 0) return;
        this.stream.write(pcmBuffer);
        this.totalPcmBytes += pcmBuffer.length;
    }

    getStats() {
        const durationSec = this.byteRate > 0 ? Math.floor(this.totalPcmBytes / this.byteRate) : 0;
        const sizeMb = (this.totalPcmBytes / (1024 * 1024)).toFixed(2) + ' MB';
        const sizeKb = (this.totalPcmBytes / 1024).toFixed(1) + ' KB';
        return {
            durationSec,
            sizeMb: this.totalPcmBytes < 1024 * 1024 ? sizeKb : sizeMb,
            totalBytes: this.totalPcmBytes + 44,
            sampleCount: Math.floor(this.totalPcmBytes / (this.bitsPerSample / 8))
        };
    }

    finalize() {
        return new Promise((resolve, reject) => {
            if (this.isClosed) {
                return resolve(this.getStats());
            }
            this.isClosed = true;

            this.stream.end(() => {
                try {
                    const fd = fs.openSync(this.filePath, 'r+');
                    const sizeBuf = Buffer.alloc(4);

                    // Patch ChunkSize at offset 4: 36 + totalPcmBytes
                    sizeBuf.writeUInt32LE(this.totalPcmBytes + 36, 0);
                    fs.writeSync(fd, sizeBuf, 0, 4, 4);

                    // Patch Subchunk2Size at offset 40: totalPcmBytes
                    sizeBuf.writeUInt32LE(this.totalPcmBytes, 0);
                    fs.writeSync(fd, sizeBuf, 0, 4, 40);

                    fs.closeSync(fd);

                    const stats = this.getStats();
                    resolve({
                        filePath: this.filePath,
                        filename: path.basename(this.filePath),
                        ...stats
                    });
                } catch (err) {
                    reject(err);
                }
            });

            this.stream.on('error', (err) => {
                reject(err);
            });
        });
    }
}

module.exports = WavWriter;
