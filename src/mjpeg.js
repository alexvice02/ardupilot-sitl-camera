// MJPEG over HTTP, shaped for Mission Planner's parser (ExtLibs/Utilities/CaptureMJPEG.cs).
//
// What that parser does, and why the format here is strict:
//  - it reads header lines byte by byte until an empty line, splitting each on ':'
//    (only lines with exactly one ':' are kept) and looks up "Content-Length" case-sensitively;
//  - then reads exactly Content-Length bytes, then consumes exactly ONE line (our trailing \r\n);
//  - the per-frame read timeout is ~3 s, so frames must keep coming even when nothing moves;
//  - if the stream ends mid-image its read loop spins forever, so we never cut a frame in half
//    on purpose (a part is always written with a single res.write()).

import { readFileSync } from 'node:fs';

export const MJPEG_HEADERS = {
  'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
  'Cache-Control': 'no-store',
};

export const framePart = (jpeg) => Buffer.concat([
  Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
  jpeg,
  Buffer.from('\r\n'),
]);

export const PLACEHOLDER_JPEG = readFileSync(new URL('../assets/placeholder.jpg', import.meta.url));

/**
 * Fan-out of JPEG frames to any number of HTTP viewers.
 *  - push(jpeg): new frame from the renderer, sent to every viewer that is not backed up;
 *  - a viewer whose socket buffer is full (writableNeedDrain) skips frames instead of queueing;
 *  - if no new frame arrived for `repeatMs`, the last frame (or the placeholder) is re-sent.
 */
export class MjpegHub {
  constructor({ repeatMs = 1000, placeholder = PLACEHOLDER_JPEG } = {}) {
    this.repeatMs = repeatMs;
    this.placeholder = placeholder;
    this.viewers = new Set();
    this.lastPart = null;      // framePart of the last real frame
    this.lastFrameAt = 0;      // Date.now() of the last real frame
    this.lastSentAt = 0;       // Date.now() of the last broadcast (real or repeated)
    this.framesIn = 0;         // total real frames received
    this.skipped = 0;          // total per-viewer drops because of backpressure
    this._placeholderPart = framePart(placeholder);
    this._timer = setInterval(() => this._tick(), Math.max(50, Math.floor(repeatMs / 4)));
    this._timer.unref();
  }

  get viewerCount() { return this.viewers.size; }

  /** Attach an HTTP response as a viewer. */
  add(req, res) {
    // No chunked encoding: the body on the wire is exactly "--frame\r\n...".
    // Without chunking the end of the body is the end of the connection.
    res.useChunkedEncodingByDefault = false;
    res.writeHead(200, { ...MJPEG_HEADERS, Connection: 'close' });
    res.socket?.setNoDelay(true);
    this.viewers.add(res);
    const drop = () => this.viewers.delete(res);
    res.on('close', drop);
    res.on('error', drop);
    res.write(this.lastPart ?? this._placeholderPart);
  }

  push(jpeg) {
    this.lastPart = framePart(jpeg);
    this.lastFrameAt = Date.now();
    this.framesIn++;
    this._broadcast(this.lastPart);
  }

  _broadcast(part) {
    this.lastSentAt = Date.now();
    for (const res of this.viewers) {
      if (res.writableNeedDrain || res.destroyed) { this.skipped++; continue; }
      res.write(part);
    }
  }

  _tick() {
    if (this.viewers.size === 0) return;
    if (Date.now() - this.lastSentAt >= this.repeatMs) {
      this._broadcast(this.lastPart ?? this._placeholderPart);
    }
  }

  close() {
    clearInterval(this._timer);
    for (const res of this.viewers) res.destroy();
    this.viewers.clear();
  }
}
