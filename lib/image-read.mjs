// image-read.mjs — read_img support: dimension sniffing + resize.
//
// Token cost of an image is ~pixels (≈ w*h/750), so an 800KB 4032×3024 photo costs ~120k
// tokens. read_img downscales to a sane edge before handing bytes to the model.
// Strategy:
//   1. @silvia-odwyer/photon-node — the same WASM decoder pi-coding-agent bundles into its
//      binary (Lanczos3). Handles JPEG/PNG/WebP/GIF identically on Windows/macOS/Linux/CI.
//   2. Pure-JS PNG decode→box-resize→re-encode (zlib only) as an offline fallback.
// Header-only dimension sniffing (PNG/JPEG/GIF/WebP/BMP) needs no decode.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const IMAGE_MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
export const IMAGE_EXTS = new Set(Object.keys(IMAGE_MIME));

export function imageMimeOf(file) { return IMAGE_MIME[path.extname(String(file)).toLowerCase()] || null; }

/** Rough vision token estimate (Anthropic-style ~w*h/750). */
export const estimateTokens = (w, h) => Math.max(1, Math.ceil((w * h) / 750));

/** Dimensions from the file header — no decoder needed. */
export function imageSize(buf) {
	if (buf.length < 10) return null;
	// PNG
	if (buf.length > 33 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
		return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25], interlace: buf[28] };
	}
	// JPEG: first SOF segment wins
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let off = 2;
		while (off + 9 < buf.length) {
			if (buf[off] !== 0xff) { off++; continue; }
			const marker = buf[off + 1];
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				const h = buf.readUInt16BE(off + 5), w = buf.readUInt16BE(off + 7);
				return { w, h, bitDepth: buf[off + 4] };
			}
			if (marker === 0xd8 || marker === 0xd9) { off += 2; continue; }
			const len = buf.readUInt16BE(off + 2);
			if (len < 2) return null;
			off += 2 + len;
		}
		return null;
	}
	// GIF
	if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
	// BMP
	if (buf.toString("ascii", 0, 2) === "BM" && buf.length > 26) return { w: Math.abs(buf.readInt32LE(18)), h: Math.abs(buf.readInt32LE(22)) };
	// WebP (VP8/VP8L/VP8X)
	if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") { // (B-06) VP8/VP8X read up to offset 29 inclusive — 29 was a RangeError
		const fourcc = buf.toString("ascii", 12, 16);
		if (fourcc === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
		if (fourcc === "VP8L") { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
		if (fourcc === "VP8X") return { w: (buf.readUIntLE(24, 3)) + 1, h: (buf.readUIntLE(27, 3)) + 1 };
		return null;
	}
	return null;
}

/* ---------------- pure-JS PNG codec (decode → resize → encode) -------------------- */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(buf) {
	if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error("not a PNG");
	let off = 8, ihdr = null;
	const idat = [];
	while (off + 12 <= buf.length) {
		const len = buf.readUInt32BE(off);
		const type = buf.toString("ascii", off + 4, off + 8);
		const data = buf.subarray(off + 8, off + 8 + len);
		if (type === "IHDR") ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], colorType: data[9], interlace: data[12] };
		else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
		off += 12 + len;
	}
	if (!ihdr) throw new Error("PNG missing IHDR");
	if (ihdr.depth !== 8) throw new Error(`PNG bit depth ${ihdr.depth} not supported`);
	if (ihdr.interlace !== 0) throw new Error("interlaced PNG not supported");
	const ch = CHANNELS[ihdr.colorType];
	if (!ch) throw new Error(`PNG color type ${ihdr.colorType} not supported`);
	const raw = zlib.inflateSync(Buffer.concat(idat));
	const stride = ihdr.w * ch;
	const px = Buffer.alloc(ihdr.h * stride);
	let src = 0;
	for (let y = 0; y < ihdr.h; y++) {
		const filter = raw[src++];
		const row = raw.subarray(src, src + stride);
		src += stride;
		const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
		const out = px.subarray(y * stride, (y + 1) * stride);
		for (let x = 0; x < stride; x++) {
			const a = x >= ch ? out[x - ch] : 0, b = prev ? prev[x] : 0, c = x >= ch && prev ? prev[x - ch] : 0;
			let v = row[x];
			switch (filter) {
				case 0: break;
				case 1: v = (v + a) & 0xff; break;
				case 2: v = (v + b) & 0xff; break;
				case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
				case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff; break; }
				default: throw new Error("bad PNG filter");
			}
			out[x] = v;
		}
	}
	// normalize to RGBA
	const rgba = Buffer.alloc(ihdr.w * ihdr.h * 4);
	for (let i = 0; i < ihdr.w * ihdr.h; i++) {
		const o = i * ch, d = i * 4;
		if (ihdr.colorType === 6) { rgba[d] = px[o]; rgba[d + 1] = px[o + 1]; rgba[d + 2] = px[o + 2]; rgba[d + 3] = px[o + 3]; }
		else if (ihdr.colorType === 2) { rgba[d] = px[o]; rgba[d + 1] = px[o + 1]; rgba[d + 2] = px[o + 2]; rgba[d + 3] = 255; }
		else if (ihdr.colorType === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[o]; rgba[d + 3] = 255; }
		else if (ihdr.colorType === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[o]; rgba[d + 3] = px[o + 1]; }
		else if (ihdr.colorType === 3) {
			// (astra misc review B-03): palette indices are NOT gray values — rendering them as
			// grayscale produced a WRONG IMAGE silently (red→near-black). Refuse; the caller
			// already falls back to an error, which is always safer than wrong content.
			throw new Error("palette PNG (colorType 3) not supported by the JS fallback decoder");
		}
	}
	return { width: ihdr.w, height: ihdr.h, rgba };
}

export function encodePng({ width, height, rgba }) {
	const stride = width * 4;
	const raw = Buffer.alloc((stride + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0; // filter: none
		rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	}
	const chunk = (type, data) => {
		const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0, 0);
		return Buffer.concat([len, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
	ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
	return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Box-filter downscale (averages source pixels per output pixel). */
export function resizeRgba(src, sw, sh, dw, dh) {
	const dst = Buffer.alloc(dw * dh * 4);
	const xr = sw / dw, yr = sh / dh;
	for (let y = 0; y < dh; y++) {
		const sy0 = Math.floor(y * yr), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * yr));
		for (let x = 0; x < dw; x++) {
			const sx0 = Math.floor(x * xr), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * xr));
			let r = 0, g = 0, b = 0, a = 0, n = 0;
			for (let sy = sy0; sy < sy1 && sy < sh; sy++) {
				for (let sx = sx0; sx < sx1 && sx < sw; sx++) {
					const i = (sy * sw + sx) * 4; r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3]; n++;
				}
			}
			const d = (y * dw + x) * 4;
			dst[d] = r / n; dst[d + 1] = g / n; dst[d + 2] = b / n; dst[d + 3] = a / n;
		}
	}
	return { width: dw, height: dh, rgba: dst };
}

function fitWithin(w, h, maxEdge) {
	const s = Math.min(1, maxEdge / Math.max(w, h));
	return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

/* ---------------- resize backends ----------------------------------------------- */
/** @silvia-odwyer/photon-node — the SAME WASM pi-coding-agent bundles into its binary
 *  (package.json: build:binary → copy-binary-assets copies photon_rs_bg.wasm). Decodes JPEG/
 *  PNG/WebP/GIF, Lanczos3 filter, identical results on Windows/macOS/Linux/CI. Lazily imported
 *  so a broken install degrades to the pure-JS PNG fallback instead of killing the server. */
let photonModule = null, photonFailed = false;
async function getPhoton() {
	if (photonModule) return photonModule;
	if (photonFailed) return null;
	try { photonModule = await import("@silvia-odwyer/photon-node"); return photonModule; }
	catch { photonFailed = true; return null; }
}

async function resizeWithPhoton(src, maxEdge, quality, mime) {
	const photon = await getPhoton();
	if (!photon) return null;
	const { PhotonImage, resize, SamplingFilter } = photon;
	let img = null, out = null;
	try {
		img = PhotonImage.new_from_byteslice(new Uint8Array(src));
		const w = img.get_width(), h = img.get_height();
		const s = Math.min(1, maxEdge / Math.max(w, h));
		out = s < 1 ? resize(img, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)), SamplingFilter.Lanczos3) : img;
		const isPng = mime === "image/png"; // keep alpha PNGs as PNG; JPEG is ~10x smaller for photos
		const bytes = isPng ? out.get_bytes() : out.get_bytes_jpeg(quality);
		return { buffer: Buffer.from(bytes), mimeType: isPng ? "image/png" : "image/jpeg", width: out.get_width(), height: out.get_height() };
	} catch {
		return null; // decode failure (corrupt/exotic) — caller falls back to the JS PNG path or original bytes
	} finally {
		try { img?.free?.(); } catch {}
		try { if (out && out !== img) out.free?.(); } catch {}
	}
}

/**
 * Read an image for the model: downscale so the longest edge ≤ maxEdge.
 * @returns {{ base64:string, mimeType:string, width:number, height:number, originalBytes:number, resizedBytes:number, method:string, tokens:number }}
 */
/** Resize is ON by default (vision tokens cost). Turn it off with PI_WEB_READ_IMG=0 (or `resize:false`
 *  on the tool call); override the longest edge with PI_WEB_READ_IMG_MAX_EDGE. Disabling does NOT make
 *  images free — the raw bytes still ship to the model, just unmodified. */
export function imageResizeConfig(env = process.env) {
	const off = /^(0|false|off|no)$/i.test(String(env.PI_WEB_READ_IMG ?? "").trim());
	const maxEdge = Math.max(128, Math.min(4096, Number(env.PI_WEB_READ_IMG_MAX_EDGE) || 1568));
	return { enabled: !off, maxEdge };
}

/** (astra misc review B-02): does the buffer's magic number actually match this MIME?
 *  Guards the original-bytes return path — extension names are never trusted for content. */
function magicMatches(buf, mime) {
	try {
		if (mime === "image/png") return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
		if (mime === "image/jpeg") return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
		if (mime === "image/gif") return buf.length > 6 && buf.toString("ascii", 0, 3) === "GIF";
		if (mime === "image/webp") return buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP";
		if (mime === "image/bmp") return buf.length > 2 && buf.toString("ascii", 0, 2) === "BM";
	} catch { /* fallthrough */ }
	return false;
}
export async function readImageForModel(filePath, { maxEdge, quality = 80, resize } = {}) {
	const cfg = imageResizeConfig();
	maxEdge = Number(maxEdge) || cfg.maxEdge;
	const enabled = resize !== undefined ? !!resize : cfg.enabled;
	const src = fs.readFileSync(filePath);
	const mime = imageMimeOf(filePath);
	if (!mime) throw new Error(`not a supported image: ${filePath}`);
	// (astra misc review B-02): ONE gate for ALL return paths — the resize-off branch and the
	// photon/fallback paths each used to serve extension-declared bytes with no content check.
	// A file that is not actually an image in its declared format must never leave this function.
	if (!magicMatches(src, mime)) throw new Error(`file content does not match ${mime} (by signature): ${filePath}`);
	const dims = imageSize(src);
	const needResize = enabled && dims && Math.max(dims.w, dims.h) > maxEdge;
	if (!enabled) {
		const d = dims || { w: 0, h: 0 };
		return { base64: src.toString("base64"), mimeType: mime, width: d.w, height: d.h, originalBytes: src.length, resizedBytes: src.length, method: "original-resize-off", tokens: estimateTokens(d.w, d.h) };
	}
	if (!needResize) {
		// (astra misc review B-02): never serve extension-declared bytes as an image without
		// checking the signature — a text file named .png would have been base64'd as image/png
		if (!magicMatches(src, mime)) throw new Error(`file content does not match ${mime} (by signature): ${filePath}`);
		const d = dims || { w: 0, h: 0 };
		return { base64: src.toString("base64"), mimeType: mime, width: d.w, height: d.h, originalBytes: src.length, resizedBytes: src.length, method: "original", tokens: estimateTokens(d.w, d.h) };
	}
	const ph = await resizeWithPhoton(src, maxEdge, quality, mime);
	if (ph) {
		return { base64: ph.buffer.toString("base64"), mimeType: ph.mimeType, width: ph.width, height: ph.height, originalBytes: src.length, resizedBytes: ph.buffer.length, method: "photon-wasm", tokens: estimateTokens(ph.width, ph.height) };
	}
	// pure-JS PNG fallback (WASM unavailable/corrupt install)
	if (mime === "image/png") {
		try {
			const decoded = decodePng(src);
				const fit = fitWithin(decoded.width, decoded.height, maxEdge);
				const png = encodePng(resizeRgba(decoded.rgba, decoded.width, decoded.height, fit.w, fit.h));
				return { base64: png.toString("base64"), mimeType: "image/png", width: fit.w, height: fit.h, originalBytes: src.length, resizedBytes: png.length, method: "png-js-resize", tokens: estimateTokens(fit.w, fit.h) };
		} catch (err) {
			/* fall through to original */
		}
	}
	return { base64: src.toString("base64"), mimeType: mime, width: dims.w, height: dims.h, originalBytes: src.length, resizedBytes: src.length, method: "original-oversize", tokens: estimateTokens(dims.w, dims.h) };
}
