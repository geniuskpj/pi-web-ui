// image-read.mjs — read_img support: dimension sniffing + resize WITHOUT npm packages.
//
// Token cost of an image is ~pixels (≈ w*h/750), so an 800KB 4032×3024 photo costs ~120k
// tokens. read_img downscales to a sane edge before handing bytes to the model.
// Strategy (fast → universal):
//   1. Python + Pillow (any OS with python3/python + PIL) — one spawn, native codecs
//   2. Windows: PowerShell + System.Drawing (built into every Windows install)
//   3. macOS: sips
//   4. Pure-JS PNG decode→box-resize→re-encode (zlib only; truecolor non-interlaced)
// If none works for the format (e.g. JPEG without an OS resizer), the original bytes are
// returned unchanged with an explicit note instead of silently blowing the context.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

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
	if (buf.length >= 29 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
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
		else { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[o]; rgba[d + 3] = 255; /* palette not supported */ }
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
function toolWorks(bin, args) { try { execFileSync(bin, args, { stdio: "pipe", timeout: 8000 }); return true; } catch { return false; } }

/** Returns Buffer for `dstPath` or null if no native backend worked. No Python/pip by design:
 *  only OS-built-in tools (Windows System.Drawing, macOS sips) — plus the pure-JS PNG
 *  fallback in readImageForModel(), which needs nothing beyond node:zlib. */
function resizeNative(src, dst, maxEdge, quality) {
	if (os.platform() === "win32") {
		// NB: Windows PowerShell 5.1 Int32-overloads [Math]::Min aggressively — use explicit doubles + if().
		const ps = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile('${src.replace(/'/g, "''")}'); $s=${maxEdge}.0/[Math]::Max($i.Width,$i.Height); if($s -gt 1.0){$s=1.0}; $w=[int][Math]::Round($i.Width*$s); $h=[int][Math]::Round($i.Height*$s); $b=New-Object System.Drawing.Bitmap($w,$h); $g=[System.Drawing.Graphics]::FromImage($b); $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($i,0,0,$w,$h); $ext=[IO.Path]::GetExtension('${dst.replace(/'/g, "''")}').ToLower(); if($ext -eq '.jpg' -or $ext -eq '.jpeg'){ $enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'; $p=New-Object System.Drawing.Imaging.EncoderParameters(1); $p.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]${quality}); $b.Save('${dst.replace(/'/g, "''")}',$enc,$p) } else { $b.Save('${dst.replace(/'/g, "''")}') } $g.Dispose(); $b.Dispose(); $i.Dispose()`;
		try { execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "pipe", timeout: 60000 }); return fs.readFileSync(dst); } catch { return null; }
	}
	if (os.platform() === "darwin" && toolWorks("sips", ["--version"])) {
		try { execFileSync("sips", ["-Z", String(maxEdge), src, "--out", dst], { stdio: "pipe", timeout: 60000 }); return fs.readFileSync(dst); } catch { return null; }
	}
	return null;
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

export function readImageForModel(filePath, { maxEdge, quality = 80, tmpDir, resize } = {}) {
	const cfg = imageResizeConfig();
	maxEdge = Number(maxEdge) || cfg.maxEdge;
	const enabled = resize !== undefined ? !!resize : cfg.enabled;
	const src = fs.readFileSync(filePath);
	const mime = imageMimeOf(filePath);
	if (!mime) throw new Error(`not a supported image: ${filePath}`);
	const dims = imageSize(src);
	const needResize = enabled && dims && Math.max(dims.w, dims.h) > maxEdge;
	if (!enabled) {
		const d = dims || { w: 0, h: 0 };
		return { base64: src.toString("base64"), mimeType: mime, width: d.w, height: d.h, originalBytes: src.length, resizedBytes: src.length, method: "original-resize-off", tokens: estimateTokens(d.w, d.h) };
	}
	if (!needResize) {
		const d = dims || { w: 0, h: 0 };
		return { base64: src.toString("base64"), mimeType: mime, width: d.w, height: d.h, originalBytes: src.length, resizedBytes: src.length, method: "original", tokens: estimateTokens(d.w, d.h) };
	}
	const dir = tmpDir || path.join(os.tmpdir(), "pi-web-read-img");
	fs.mkdirSync(dir, { recursive: true });
	const keepPng = mime === "image/png";
	const dst = path.join(dir, `read-img-${process.pid}-${Date.now()}.${keepPng ? "png" : "jpg"}`);
	const nativeOut = resizeNative(filePath, dst, maxEdge, quality);
	if (nativeOut) {
		const d = imageSize(nativeOut) || { w: 0, h: 0 };
		try { fs.unlinkSync(dst); } catch { /* ignore */ }
		return { base64: nativeOut.toString("base64"), mimeType: keepPng ? "image/png" : "image/jpeg", width: d.w, height: d.h, originalBytes: src.length, resizedBytes: nativeOut.length, method: "native-resize", tokens: estimateTokens(d.w, d.h) };
	}
	// pure-JS fallback: PNG only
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
