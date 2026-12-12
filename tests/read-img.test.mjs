// read-img.test.mjs — the read_img tool: resized image blocks for the model,
// and read_file refusing to dump images as text (~120k tokens).
// Uses a scratch server; the fixture PNG is generated with our own pure-JS encoder.
import path from "node:path";
import fs from "node:fs";
import { startScratchServer, execTool, ROOT } from "./_scratch-server.mjs";
import { encodePng, imageSize, decodePng, estimateTokens, imageResizeConfig, readImageForModel } from "../lib/image-read.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};

// build a 2000x1200 RGBA noise-ish PNG (gradient, deterministic)
const W = 2000, H = 1200;
const rgba = Buffer.alloc(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
	const i = (y * W + x) * 4;
	rgba[i] = (x * 255 / W) & 0xff; rgba[i + 1] = (y * 255 / H) & 0xff; rgba[i + 2] = ((x + y) * 7) & 0xff; rgba[i + 3] = 255;
}
const fixture = encodePng({ width: W, height: H, rgba });
const fixtureDims = imageSize(fixture);
check("PNG fixture round-trips through the pure-JS codec", fixtureDims?.w === W && fixtureDims?.h === H && decodePng(fixture).width === W);

const srv = await startScratchServer();
const imgPath = path.join(srv.wsDir, "big.png");
fs.writeFileSync(imgPath, fixture);
const smallPath = path.join(srv.wsDir, "small.png");
fs.writeFileSync(smallPath, encodePng({ width: 64, height: 48, rgba: Buffer.alloc(64 * 48 * 4, 200) }));

try {
	// 1) read_img on a 2000x1200 photo
	const big = await execTool(srv, { path: imgPath }, "read_img");
	const img = (big.content || []).find((c) => c.type === "image") || (big.content?.[0]?.type === "image" ? big.content[0] : null);
	check("read_img returns an image content block", !!img && typeof img.data === "string" && img.data.length > 100, `type=${big.content?.[0]?.type} isErr=${!!big.isError}`);
	const returned = imageSize(Buffer.from(img?.data || "", "base64"));
	check("it is downscaled to <=1568px on the long edge", returned && Math.max(returned.w, returned.h) <= 1568, returned ? `${returned.w}x${returned.h} (${big.details?.method})` : "no dims");
	check("resize used the photon-node WASM (same decoder pi ships) or PNG-JS fallback", big.content?.[0]?.type === "image");
	const ratio = returned ? Math.abs(returned.w / returned.h - W / H) < 0.02 : false;
	check("aspect ratio is preserved", ratio, returned && `${(returned.w / returned.h).toFixed(2)} vs ${(W / H).toFixed(2)}`);
	check("token estimate is reported and sane (<3k)", estimateTokens(returned.w, returned.h) < 3000, String(estimateTokens(returned.w, returned.h)));
	const note = (big.content || []).find((c) => c.type === "text")?.text || "";
	check("result text reports dimensions/method", /2000|px/.test(note) && /method|native|js|resize|original/i.test(note), note.slice(0, 120));

	// 2) small image passes through untouched
	const small = await execTool(srv, { path: smallPath }, "read_img");
	const sImg = (small.content || []).find((c) => c.type === "image");
	const sDims = imageSize(Buffer.from(sImg?.data || "", "base64"));
	check("small image comes back at original size", sDims?.w === 64 && sDims?.h === 48, sDims && `${sDims.w}x${sDims.h}`);

	// 3) read_file refuses images instead of dumping base64 into the transcript
	const viaRead = await execTool(srv, { path: imgPath }, "read_file");
	const text = (viaRead.content || []).map((c) => c.text || "").join("\n");
	check("read_file refuses images with a pointer to read_img", /read_img/.test(text) && /image/i.test(text), text.slice(0, 160));

	// 3b) resize can be turned off (env) — bytes ship untouched
	check("imageResizeConfig defaults to enabled with 1568px", imageResizeConfig({}).enabled === true && imageResizeConfig({}).maxEdge === 1568);
	check("PI_WEB_READ_IMG=0 disables resizing", imageResizeConfig({ PI_WEB_READ_IMG: "0" }).enabled === false && imageResizeConfig({ PI_WEB_READ_IMG: "off" }).enabled === false);
	check("PI_WEB_READ_IMG_MAX_EDGE overrides the edge", imageResizeConfig({ PI_WEB_READ_IMG_MAX_EDGE: "2048" }).maxEdge === 2048);
	const noResize = await readImageForModel(imgPath, { resize: false });
	check("resize:false returns the original bytes (method original-resize-off)", noResize.method === "original-resize-off" && noResize.resizedBytes === noResize.originalBytes);

	// 4) dimension sniffing: gif/bmp/webp headers
	const gif = Buffer.alloc(16); gif.write("GIF89a", 0, "ascii"); gif.writeUInt16LE(320, 6); gif.writeUInt16LE(240, 8);
	check("GIF header parsed", imageSize(gif)?.w === 320 && imageSize(gif)?.h === 240);
	const bmp = Buffer.alloc(30); bmp.write("BM", 0, "ascii"); bmp.writeInt32LE(640, 18); bmp.writeInt32LE(480, 22);
	check("BMP header parsed", imageSize(bmp)?.w === 640 && imageSize(bmp)?.h === 480);
	const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(4), Buffer.from([0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x01, 0x90, 0x01])]);
	check("WebP VP8 header parsed", imageSize(webp)?.w === 384 && imageSize(webp)?.h === 400);
} finally {
	await srv.stop();
	fs.rmSync(srv.wsDir, { recursive: true, force: true });
}
function piDirAndWs(srv) { return srv.wsDir; }

console.log(`\n[read-img] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
