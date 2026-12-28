const fs = require('fs');
const path = require('path');

// Helper to encode EBML variable-length integer (VINT)
function encodeVInt(value) {
    if (value < 0x7F) {
        return Buffer.from([0x80 | value]);
    } else if (value < 0x3FFF) {
        return Buffer.from([(0x40 | (value >> 8)), value & 0xFF]);
    } else if (value < 0x1FFFFF) {
        return Buffer.from([(0x20 | (value >> 16)), (value >> 8) & 0xFF, value & 0xFF]);
    } else if (value < 0x0FFFFFFF) {
        return Buffer.from([(0x10 | (value >> 24)), (value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF]);
    } else {
        const buf = Buffer.alloc(8);
        buf.writeBigUInt64BE(0x0100000000000000n | BigInt(value));
        return buf;
    }
}

function ebmlElement(idBytes, data) {
    const id = Buffer.isBuffer(idBytes) ? idBytes : Buffer.from(idBytes);
    const body = Buffer.isBuffer(data) ? data : (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data));
    const size = encodeVInt(body.length);
    return Buffer.concat([id, size, body]);
}

function ebmlInt(idBytes, val) {
    let buf;
    if (val <= 0xFF) {
        buf = Buffer.from([val]);
    } else if (val <= 0xFFFF) {
        buf = Buffer.alloc(2);
        buf.writeUInt16BE(val);
    } else if (val <= 0xFFFFFF) {
        buf = Buffer.from([(val >> 16) & 0xFF, (val >> 8) & 0xFF, val & 0xFF]);
    } else {
        buf = Buffer.alloc(4);
        buf.writeUInt32BE(val);
    }
    return ebmlElement(idBytes, buf);
}

function ebmlFixedUint2(idBytes, val) {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(val || 0))), 0);
    return Buffer.concat([Buffer.from(idBytes), Buffer.from([0x82]), buf]);
}

function parseJpegDimensions(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 10 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
    let pos = 2;
    while (pos + 4 < buf.length) {
        if (buf[pos] !== 0xFF) {
            pos++;
            continue;
        }
        while (pos < buf.length && buf[pos] === 0xFF) pos++;
        if (pos >= buf.length) break;
        const marker = buf[pos++];
        if (marker === 0xD9 || marker === 0xDA) break; // EOI / SOS
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue; // standalone markers
        if (pos + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(pos);
        if (segLen < 2 || pos + segLen > buf.length) break;
        const isSof = (marker >= 0xC0 && marker <= 0xC3) ||
                      (marker >= 0xC5 && marker <= 0xC7) ||
                      (marker >= 0xC9 && marker <= 0xCB) ||
                      (marker >= 0xCD && marker <= 0xCF);
        if (isSof && segLen >= 7 && pos + 7 <= buf.length) {
            const height = buf.readUInt16BE(pos + 3);
            const width = buf.readUInt16BE(pos + 5);
            if (width > 0 && height > 0) return { width, height };
        }
        pos += segLen;
    }
    return null;
}

function ebmlString(idBytes, str) {
    return ebmlElement(idBytes, Buffer.from(str, 'utf8'));
}

class MkvWriter {
    /**
     * @param {string} filePath - Absolute path to target .mkv file
     * @param {number} width - Video frame width (default: 540)
     * @param {number} height - Video frame height (default: 1200)
     */
    constructor(filePath, width = 540, height = 1200) {
        this.filePath = filePath;
        this.width = width || 540;
        this.height = height || 1200;
        
        // Ensure parent directory exists
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        this.stream = fs.createWriteStream(filePath, { highWaterMark: 1024 * 1024 });
        this.startTime = 0;
        this.frameCount = 0;
        this.totalBytes = 0;
        this.bytesWritten = 0;
        this.currentClusterTime = -1;
        this.currentClusterSizePos = -1;
        this.currentClusterDataStart = -1;
        this.clusters = [];
        this.segmentSizePos = -1;
        this.segmentDataStart = -1;
        this.durationValuePos = -1;
        this.pixelWidthOffset = -1;
        this.pixelHeightOffset = -1;
        this.displayWidthOffset = -1;
        this.displayHeightOffset = -1;
        this.detectedWidth = null;
        this.detectedHeight = null;
        this.lastTimestamp = 0;
        this.isClosed = false;

        this.writeHeader();
    }

    _writeRaw(buf) {
        this.stream.write(buf);
        this.bytesWritten += buf.length;
    }

    writeHeader() {
        // 1. EBML Header (0x1A45DFA3)
        const ebmlHeader = ebmlElement([0x1A, 0x45, 0xDF, 0xA3], Buffer.concat([
            ebmlInt([0x42, 0x86], 1),             // EBMLVersion: 1
            ebmlInt([0x42, 0xF7], 1),             // EBMLReadVersion: 1
            ebmlInt([0x42, 0xF2], 4),             // EBMLMaxIDLength: 4
            ebmlInt([0x42, 0xF3], 8),             // EBMLMaxSizeLength: 8
            ebmlString([0x42, 0x82], "matroska"), // DocType: "matroska"
            ebmlInt([0x42, 0x87], 4),             // DocTypeVersion: 4
            ebmlInt([0x42, 0xF5], 2)              // DocTypeReadVersion: 2
        ]));
        this._writeRaw(ebmlHeader);

        // 2. Segment Element (0x18538067) with 8-byte size placeholder (patched on finalize)
        this._writeRaw(Buffer.from([0x18, 0x53, 0x80, 0x67]));
        this.segmentSizePos = this.bytesWritten;
        this._writeRaw(Buffer.from([0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]));
        this.segmentDataStart = this.bytesWritten;

        // 3. Segment Info Element (0x1549A966) with 8-byte float Duration placeholder (0x4489)
        const infoBodyPrefix = Buffer.concat([
            ebmlInt([0x2A, 0xD7, 0xB1], 1000000),         // TimestampScale: 1,000,000 ns (1ms per tick)
            ebmlString([0x4D, 0x80], "Testcnnct PC Engine"), // MuxingApp
            ebmlString([0x57, 0x41], "Testcnnct Screen Recorder"), // WritingApp
            Buffer.from([0x44, 0x89, 0x88])               // Duration ID + 8-byte VINT size
        ]);
        const durationPlaceholder = Buffer.alloc(8, 0);
        const infoBody = Buffer.concat([infoBodyPrefix, durationPlaceholder]);
        const infoSize = encodeVInt(infoBody.length);
        const infoHeaderLen = 4 + infoSize.length;
        this.durationValuePos = this.bytesWritten + infoHeaderLen + infoBodyPrefix.length;
        this._writeRaw(Buffer.concat([Buffer.from([0x15, 0x49, 0xA9, 0x66]), infoSize, infoBody]));

        // 4. Tracks Element (0x1654AE6B)
        const pwEl = ebmlFixedUint2([0xB0], this.width);         // PixelWidth
        const phEl = ebmlFixedUint2([0xBA], this.height);        // PixelHeight
        const dwEl = ebmlFixedUint2([0x54, 0xB0], this.width);   // DisplayWidth
        const dhEl = ebmlFixedUint2([0x54, 0xBA], this.height);  // DisplayHeight
        const videoSettingsContent = Buffer.concat([pwEl, phEl, dwEl, dhEl]);
        const videoSettings = ebmlElement([0xE0], videoSettingsContent);

        const trackEntry = ebmlElement([0xAE], Buffer.concat([
            ebmlInt([0xD7], 1),                          // TrackNumber: 1
            ebmlInt([0x73, 0xC5], 1),                    // TrackUID: 1
            ebmlInt([0x83], 1),                          // TrackType: 1 (Video)
            ebmlInt([0x88], 1),                          // FlagDefault: 1
            ebmlInt([0x23, 0xE3, 0x83], 100000000),      // DefaultDuration: 100ms (10fps fallback)
            ebmlString([0x86], "V_MJPEG"),               // CodecID: V_MJPEG
            videoSettings
        ]));

        const tracks = ebmlElement([0x16, 0x54, 0xAE, 0x6B], trackEntry);
        const vscStart = this.bytesWritten + tracks.length - videoSettingsContent.length;
        this.pixelWidthOffset = vscStart + pwEl.length - 2;
        this.pixelHeightOffset = vscStart + pwEl.length + phEl.length - 2;
        this.displayWidthOffset = vscStart + pwEl.length + phEl.length + dwEl.length - 2;
        this.displayHeightOffset = vscStart + videoSettingsContent.length - 2;
        this._writeRaw(tracks);
    }

    /**
     * Append a raw JPEG frame buffer to the recording stream
     * @param {Buffer} jpegBuffer - Raw JPEG frame bytes
     * @param {number} [timestampMs] - Millisecond timestamp
     */
    addFrame(jpegBuffer, timestampMs = Date.now()) {
        if (this.isClosed || !jpegBuffer || jpegBuffer.length < 4) return;
        const buf = Buffer.isBuffer(jpegBuffer) ? jpegBuffer : Buffer.from(jpegBuffer);
        // Guard: only accept valid JPEG frames (SOI 0xFF 0xD8)
        if (buf[0] !== 0xFF || buf[1] !== 0xD8) return;

        if (this.startTime === 0) {
            this.startTime = timestampMs;
        }
        if (!this.detectedWidth) {
            const dims = parseJpegDimensions(buf);
            if (dims) {
                this.detectedWidth = dims.width;
                this.detectedHeight = dims.height;
            }
        }
        const relTime = Math.max(0, timestampMs - this.startTime);

        // Start new cluster every ~5000ms or on the very first frame
        if (this.currentClusterTime < 0 || (relTime - this.currentClusterTime) >= 5000) {
            if (this.currentClusterSizePos >= 0 && this.bytesWritten >= this.currentClusterDataStart) {
                this.clusters.push({
                    sizePos: this.currentClusterSizePos,
                    dataStart: this.currentClusterDataStart,
                    dataEnd: this.bytesWritten
                });
            }
            this.currentClusterTime = relTime;
            this.currentClusterSizePos = this.bytesWritten + 4;
            // Write Cluster Element (0x1F43B675) with 8-byte size placeholder
            this._writeRaw(Buffer.from([0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]));
            this.currentClusterDataStart = this.bytesWritten;
            // Cluster Timestamp (0xE7)
            this._writeRaw(ebmlInt([0xE7], relTime));
        }

        // Relative timecode inside cluster (clamped to int16 range)
        const blockRelTime = Math.max(0, Math.min(32767, relTime - this.currentClusterTime));

        // SimpleBlock header: Track 1 (0x81), 16-bit timecode, Flags 0x80 (Keyframe)
        const blockHeader = Buffer.alloc(4);
        blockHeader[0] = 0x81;
        blockHeader.writeInt16BE(blockRelTime, 1);
        blockHeader[3] = 0x80;

        // SimpleBlock Element (0xA3)
        const blockPayload = Buffer.concat([blockHeader, buf]);
        const blockElement = ebmlElement([0xA3], blockPayload);
        this._writeRaw(blockElement);

        this.frameCount++;
        this.totalBytes += buf.length;
        this.lastTimestamp = relTime;
    }

    /**
     * Get live recording metrics
     */
    getStats() {
        const elapsedSec = Math.max(0, Math.round((this.lastTimestamp || (this.startTime ? Date.now() - this.startTime : 0)) / 1000));
        const sizeMb = (this.totalBytes / (1024 * 1024)).toFixed(1) + ' MB';
        return {
            durationSec: elapsedSec,
            framesCount: this.frameCount,
            totalBytes: this.totalBytes,
            sizeMb
        };
    }

    /**
     * Finalize the recording and close the file
     * @returns {Promise<object>}
     */
    finalize() {
        if (this.isClosed) {
            return Promise.resolve({
                filePath: this.filePath,
                filename: path.basename(this.filePath),
                frameCount: this.frameCount,
                totalBytes: this.totalBytes,
                durationSec: Math.round(this.lastTimestamp / 1000),
                sizeMb: (this.totalBytes / (1024 * 1024)).toFixed(2) + ' MB'
            });
        }
        this.isClosed = true;

        return new Promise((resolve, reject) => {
            this.stream.end(() => {
                try {
                    const totalFileSize = this.bytesWritten;
                    const finalDurationMs = this.startTime > 0 ? Math.max(this.lastTimestamp, Date.now() - this.startTime) : 0;
                    const fd = fs.openSync(this.filePath, 'r+');
                    try {
                        if (this.currentClusterSizePos >= 0 && totalFileSize >= this.currentClusterDataStart) {
                            this.clusters.push({
                                sizePos: this.currentClusterSizePos,
                                dataStart: this.currentClusterDataStart,
                                dataEnd: totalFileSize
                            });
                            this.currentClusterSizePos = -1;
                        }
                        for (const cluster of this.clusters) {
                            if (cluster.sizePos >= 0 && cluster.dataEnd >= cluster.dataStart) {
                                const clusterSizeBuf = Buffer.alloc(8);
                                clusterSizeBuf.writeBigUInt64BE(0x0100000000000000n | BigInt(cluster.dataEnd - cluster.dataStart));
                                fs.writeSync(fd, clusterSizeBuf, 0, 8, cluster.sizePos);
                            }
                        }
                        if (this.segmentSizePos >= 0 && totalFileSize >= this.segmentDataStart) {
                            const segSizeBuf = Buffer.alloc(8);
                            segSizeBuf.writeBigUInt64BE(0x0100000000000000n | BigInt(totalFileSize - this.segmentDataStart));
                            fs.writeSync(fd, segSizeBuf, 0, 8, this.segmentSizePos);
                        }
                        if (this.durationValuePos >= 0) {
                            const durBuf = Buffer.alloc(8);
                            durBuf.writeDoubleBE(finalDurationMs, 0);
                            fs.writeSync(fd, durBuf, 0, 8, this.durationValuePos);
                        }
                        const finalW = Math.max(1, Math.min(65535, Math.round(this.detectedWidth || this.width)));
                        const finalH = Math.max(1, Math.min(65535, Math.round(this.detectedHeight || this.height)));
                        const dimBuf = Buffer.alloc(2);
                        dimBuf.writeUInt16BE(finalW, 0);
                        if (this.pixelWidthOffset >= 0) fs.writeSync(fd, dimBuf, 0, 2, this.pixelWidthOffset);
                        if (this.displayWidthOffset >= 0) fs.writeSync(fd, dimBuf, 0, 2, this.displayWidthOffset);
                        dimBuf.writeUInt16BE(finalH, 0);
                        if (this.pixelHeightOffset >= 0) fs.writeSync(fd, dimBuf, 0, 2, this.pixelHeightOffset);
                        if (this.displayHeightOffset >= 0) fs.writeSync(fd, dimBuf, 0, 2, this.displayHeightOffset);
                    } finally {
                        fs.closeSync(fd);
                    }
                    const durationSec = Math.round(finalDurationMs / 1000);
                    const sizeMb = (this.totalBytes / (1024 * 1024)).toFixed(2) + ' MB';
                    resolve({
                        filePath: this.filePath,
                        filename: path.basename(this.filePath),
                        frameCount: this.frameCount,
                        totalBytes: this.totalBytes,
                        durationSec,
                        sizeMb
                    });
                } catch (err) {
                    reject(err);
                }
            });
            this.stream.on('error', reject);
        });
    }
}

module.exports = { MkvWriter };
