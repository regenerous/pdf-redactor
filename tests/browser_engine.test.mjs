import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DocError,
  createBackend,
  createLocalRequest,
  normalizeColor,
  openSession,
  redactedFilename,
  safeFilename,
} from "../docs/app/engine.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "redactor-browser-"));
const TOKEN = "472-19-8831";
let failed = 0;

function check(condition, message) {
  if (condition) {
    console.log(`ok ${message}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${message}`);
}

function python(script, args = []) {
  return execFileSync("python3", ["-c", script, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

python(`
import pathlib, pymupdf, sys
out = pathlib.Path(sys.argv[1])
token = sys.argv[2]
document = pymupdf.open()
first = document.new_page()
first.insert_text((72, 80), f"SSN {token} remains", fontsize=14)
first.insert_text((72, 120), f"{token} again and KeepMe", fontsize=14)
second = document.new_page()
second.insert_text((72, 80), f"Page two {token}", fontsize=14)
document.set_metadata({"title": token, "author": "Ada"})
document.set_toc([[1, token, 1]])
(out / "form.pdf").write_bytes(document.tobytes())

rot = pymupdf.open()
page = rot.new_page(width=400, height=500)
page.insert_text((72, 100), "RotateMe stays", fontsize=20)
page.set_rotation(90)
(out / "rot.pdf").write_bytes(rot.tobytes())

img = pymupdf.open()
page = img.new_page(width=200, height=200)
pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 80, 80), 0)
pixmap.set_rect(pixmap.irect, (255, 0, 0))
page.insert_image(pymupdf.Rect(40, 40, 140, 140), pixmap=pixmap)
page.draw_line((20, 100), (180, 100), color=(0, 1, 0), width=4)
(out / "scan.pdf").write_bytes(img.tobytes())

locked = pymupdf.open()
page = locked.new_page()
page.insert_text((72, 72), "Secret")
(out / "locked.pdf").write_bytes(locked.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="owner-pass", user_pw="user-pass"))
`, [dir, TOKEN]);

function inspect(bytes) {
  const path = join(dir, "saved.pdf");
  writeFileSync(path, bytes);
  return JSON.parse(python(`
import json, pymupdf, sys
doc = pymupdf.open(sys.argv[1])
pix = doc[0].get_pixmap(alpha=False, colorspace=pymupdf.csRGB)
def sample(x, y):
    if x < 0 or y < 0 or x >= pix.width or y >= pix.height:
        return None
    i = (y * pix.width + x) * pix.n
    return list(pix.samples[i:i+3])
print(json.dumps({
    "pages": [page.get_text() for page in doc],
    "title": doc.metadata["title"],
    "author": doc.metadata["author"],
    "toc": doc.get_toc(),
    "sample": {
        "inside": sample(55, 70),
        "image": sample(120, 70),
        "line": sample(30, 100),
        "rotate": sample(407, 110),
        "stays": sample(407, 185),
    },
}))
`, [path]));
}

function word(session, page, text) {
  return session.wordsForDisplay(page).words.find((item) => item.text === text);
}

const expected = JSON.parse(python(`
import json, sys
from redactor.engine import DocumentSession
session = DocumentSession(open(sys.argv[1], "rb").read(), "intake.pdf")
rotated = DocumentSession(open(sys.argv[2], "rb").read(), "rotated.pdf")
print(json.dumps({
    "form": [session.words_for_display(0), session.words_for_display(1)],
    "rot": rotated.words_for_display(0),
}))
`, [join(dir, "form.pdf"), join(dir, "rot.pdf")]));

const form = openSession(readFileSync(join(dir, "form.pdf")), "intake.pdf");
for (const page of [0, 1]) {
  const actual = form.wordsForDisplay(page);
  check(Math.abs(actual.width - expected.form[page].width) < 0.01, `page ${page} width`);
  check(Math.abs(actual.height - expected.form[page].height) < 0.01, `page ${page} height`);
  check(actual.words.length === expected.form[page].words.length, `page ${page} word count`);
  for (let index = 0; index < actual.words.length; index += 1) {
    const got = actual.words[index];
    const want = expected.form[page].words[index];
    const close = ["x0", "y0", "x1", "y1"].every((key) => Math.abs(got[key] - want[key]) < 0.02);
    check(got.text === want.text && close, `page ${page} word ${want.text}`);
  }
}

const target = word(form, 0, TOKEN);
const original = Buffer.from(form.data);
const first = form.addArea(0, target.x0, target.y0, target.x1, target.y1, TOKEN, "#000000");
check(first.remaining === 2, "one click leaves two copies");
const savedOnce = form.exportPdf();
check(Buffer.from(form.data).equals(original), "original bytes stay unchanged");
const once = inspect(savedOnce);
check(once.pages[0].split(TOKEN).length - 1 === 1, "first page keeps one copy");
check(once.pages[0].includes("remains") && once.pages[0].includes("KeepMe"), "neighbors stay");
check(once.pages[1].includes(TOKEN), "page two is untouched");

const other = word(form, 0, "KeepMe");
form.addArea(0, other.x0, other.y0, other.x1, other.y1, "KeepMe", "#c4453c");
const summary = Object.fromEntries(form.stringSummary().map((row) => [row.text, row]));
check(form.stringSummary()[0].text === "KeepMe", "newest string is first");
check(summary[TOKEN].count === 1 && summary[TOKEN].remaining === 2, "token summary before redact all");
check(summary.KeepMe.remaining === 0, "KeepMe has no copies left");
check(form.redactAll(TOKEN, "#111111") === 2, "redact all covers the copies still open");
const finished = Object.fromEntries(form.stringSummary().map((row) => [row.text, row]));
check(finished[TOKEN].remaining === 0 && finished[TOKEN].count === 3, "every token copy is marked");
const tokenItem = form.redactions.find((item) => item.text === TOKEN);
form.remove(tokenItem.id);
const afterUndo = Object.fromEntries(form.stringSummary().map((row) => [row.text, row]));
check(afterUndo[TOKEN].remaining === 1 && afterUndo[TOKEN].count === 2, "undo brings one copy back");
form.close();

const all = openSession(readFileSync(join(dir, "form.pdf")), "intake.pdf");
check(all.redactAll(TOKEN, "#c4453c") === 3, "redact all finds three copies");
const wiped = all.exportPdf();
const wipedInfo = inspect(wiped);
const wipedText = wipedInfo.pages.join("\n");
check(!wipedText.includes(TOKEN), "saved text has no token");
check(wipedText.includes("KeepMe") && wipedText.includes("remains"), "other words survive redact all");
check(!Buffer.from(wiped).includes(Buffer.from(TOKEN)), "token bytes are gone");
check(wipedInfo.title === "" || wipedInfo.title == null, "title metadata is cleared");
check(wipedInfo.author === "Ada", "other metadata stays");
check(wipedInfo.toc[0][1] === "Redacted", "outline title is redacted");
all.close();

const boxed = openSession(readFileSync(join(dir, "form.pdf")), "intake.pdf");
const keep = word(boxed, 0, "KeepMe");
boxed.addArea(0, keep.x0 + 1, keep.y0 + 1, keep.x1 - 1, keep.y1 - 1, null, "#111111");
const boxedText = inspect(boxed.exportPdf()).pages[0];
check(!boxedText.includes("KeepMe") && boxedText.includes("remains"), "a box removes the text under it");
boxed.close();

const rotated = openSession(readFileSync(join(dir, "rot.pdf")), "rotated.pdf");
const shown = rotated.wordsForDisplay(0);
check(Math.abs(shown.width - expected.rot.width) < 0.01, "rotated page width");
const rotateWord = shown.words.find((item) => item.text === "RotateMe");
const wanted = expected.rot.words.find((item) => item.text === "RotateMe");
check(rotateWord && ["x0", "y0", "x1", "y1"].every((key) => Math.abs(rotateWord[key] - wanted[key]) < 0.02), "rotated word box");
rotated.addArea(0, rotateWord.x0, rotateWord.y0, rotateWord.x1, rotateWord.y1, "RotateMe", "#0000ff");
const rotatedInfo = inspect(rotated.exportPdf());
check(!rotatedInfo.pages[0].includes("RotateMe") && rotatedInfo.pages[0].includes("stays"), "rotated redaction hits the visible word");
check(rotatedInfo.sample.rotate[2] === 255 && rotatedInfo.sample.rotate[0] === 0, "rotated block is blue");
check(rotatedInfo.sample.stays[0] === 255, "text beside the block stays");
rotated.close();

const scan = openSession(readFileSync(join(dir, "scan.pdf")), "scan.pdf");
scan.addArea(0, 40, 40, 90, 140, null, "#0000ff");
const pixels = inspect(scan.exportPdf()).sample;
check(pixels.inside.join(",") === "0,0,255", "picture pixels inside the box are replaced");
check(pixels.image.join(",") === "255,0,0", "picture pixels outside the box stay");
check(pixels.line[1] > 200, "a line crossing the box remains outside it");
scan.close();

const duplicate = openSession(readFileSync(join(dir, "form.pdf")), "intake.pdf");
const remains = word(duplicate, 0, "remains");
duplicate.addArea(0, remains.x0, remains.y0, remains.x1, remains.y1, "remains", "#000");
duplicate.addArea(0, remains.x0, remains.y0, remains.x1, remains.y1, "remains", "#000");
check(duplicate.redactions.length === 1, "a second click does not stack");
duplicate.close();

const undo = openSession(readFileSync(join(dir, "form.pdf")), "intake.pdf");
const marked = word(undo, 0, "remains");
undo.addArea(0, marked.x0, marked.y0, marked.x1, marked.y1, "remains", "#fff");
undo.removeText("remains");
check(undo.redactions.length === 0, "undo removes the string");
let refused = false;
try {
  undo.exportPdf();
} catch (error) {
  refused = error instanceof DocError;
}
check(refused, "saving with nothing redacted is refused");
undo.close();

for (const [bytes, name, message] of [
  [readFileSync(join(dir, "locked.pdf")), "locked.pdf", "password-protected"],
  [new TextEncoder().encode("not a pdf"), "notes.txt", "Choose a PDF"],
  [new Uint8Array(), "empty.pdf", "empty"],
]) {
  let matched = false;
  try {
    openSession(bytes, name);
  } catch (error) {
    matched = error instanceof DocError && error.message.includes(message);
  }
  check(matched, `rejects ${name}`);
}

check(safeFilename("../../secret.pdf") === "secret.pdf", "safe filename");
check(safeFilename("photo.JPEG") === "photo.jpeg", "jpeg filename");
check(safeFilename("anim.gif") === "anim.gif", "gif filename");
check(redactedFilename("secret.pdf") === "secret-redacted.pdf", "redacted filename");
check(redactedFilename("secret-redacted.pdf") === "secret-redacted.pdf", "already redacted filename");
check(redactedFilename("photo.jpeg") === "photo-redacted.jpeg", "redacted jpeg filename");
check(redactedFilename("anim.gif") === "anim-redacted.png", "redacted gif filename");
check(redactedFilename("scan.tiff", "pdf") === "scan-redacted.pdf", "redacted multipage tiff filename");
check(normalizeColor("#abc") === "#aabbcc", "short color");

python(`
import pathlib, struct, sys, pymupdf
out = pathlib.Path(sys.argv[1])

def solid(width, height, color, alpha=False):
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, width, height), int(alpha))
    pix.set_rect(pix.irect, color)
    return pix

card = solid(80, 60, (240, 10, 10))
card.set_rect(pymupdf.IRect(0, 0, 10, 10), (10, 220, 30))
(out / "card.png").write_bytes(card.tobytes("png"))
overlay = solid(40, 30, (10, 20, 30, 128), alpha=True)
(out / "overlay.png").write_bytes(overlay.tobytes("png"))
badge = solid(80, 60, (240, 10, 10))
jpeg = badge.tobytes("jpeg", jpg_quality=95)
(out / "badge.jpg").write_bytes(jpeg)
turn = solid(60, 40, (200, 0, 0))
turn.set_rect(pymupdf.IRect(0, 0, 8, 8), (0, 255, 0))
raw = turn.tobytes("jpeg", jpg_quality=95)
entry = struct.pack("<HHII", 0x0112, 3, 1, 6)
tiff_exif = b"II*\\x00" + struct.pack("<I", 8) + struct.pack("<H", 1) + entry + struct.pack("<I", 0)
payload = b"Exif\\x00\\x00" + tiff_exif
segment = b"\\xff\\xe1" + struct.pack(">H", len(payload) + 2) + payload
(out / "turn.jpg").write_bytes(raw[:2] + segment + raw[2:])

def bmp(width, height, color):
    row = bytes((color[2], color[1], color[0])) * width
    pad = (4 - (len(row) % 4)) % 4
    pixels = (row + b"\\x00" * pad) * height
    offset = 54
    header = struct.pack("<2sIHHI", b"BM", offset + len(pixels), 0, 0, offset)
    dib = struct.pack("<IiiHHIIiiII", 40, width, height, 1, 24, 0, len(pixels), 2835, 2835, 0, 0)
    return header + dib + pixels

(out / "scan.bmp").write_bytes(bmp(20, 16, (255, 0, 0)))
(out / "still.gif").write_bytes(
    b"GIF87a\\x04\\x00\\x04\\x00\\x81\\x00\\x00\\xff\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00,"
    b"\\x00\\x00\\x00\\x00\\x04\\x00\\x04\\x00\\x00\\x08\\t\\x00\\x01\\x08\\x1cH\\xb0 \\x80\\x80\\x00;"
)
(out / "move.gif").write_bytes(
    b"GIF89a\\x04\\x00\\x04\\x00\\x81\\x00\\x00\\xff\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00!\\xff\\x0b"
    b"NETSCAPE2.0\\x03\\x01\\x00\\x00\\x00!\\xf9\\x04\\x08\\n\\x00\\x00\\x00,\\x00\\x00\\x00\\x00\\x04\\x00\\x04\\x00\\x00"
    b"\\x08\\t\\x00\\x01\\x08\\x1cH\\xb0 \\x80\\x80\\x00!\\xf9\\x04\\x08\\n\\x00\\x00\\x00,\\x00\\x00\\x00\\x00\\x04\\x00"
    b"\\x04\\x00\\x81\\x00\\x00\\xff\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x08\\t\\x00\\x01\\x08\\x1cH\\xb0 \\x80\\x80\\x00;"
)
(out / "shot.webp").write_bytes(b"RIFF\\x00\\x00\\x00\\x00WEBP")

def tiff(colors, width, height):
    count = len(colors)
    ifd_size = 2 + 10 * 12 + 4
    ifd_start = 8
    bits_start = ifd_start + count * ifd_size
    strip_start = bits_start + count * 6
    strip_bytes = width * height * 3
    blob = bytearray(strip_start + count * strip_bytes)
    blob[0:8] = b"II*\\x00" + struct.pack("<I", ifd_start)
    strip_off = strip_start
    pixel_count = width * height
    for index, color in enumerate(colors):
        ifd = ifd_start + index * ifd_size
        bits_off = bits_start + index * 6
        blob[bits_off:bits_off + 6] = struct.pack("<HHH", 8, 8, 8)
        blob[strip_off:strip_off + strip_bytes] = bytes(color) * pixel_count
        next_ifd = ifd_start + (index + 1) * ifd_size if index + 1 < count else 0
        blob[ifd:ifd + 2] = struct.pack("<H", 10)
        entries = (
            (256, 3, 1, width),
            (257, 3, 1, height),
            (258, 3, 3, bits_off),
            (259, 3, 1, 1),
            (262, 3, 1, 2),
            (273, 4, 1, strip_off),
            (277, 3, 1, 3),
            (278, 3, 1, height),
            (279, 4, 1, strip_bytes),
            (284, 3, 1, 1),
        )
        position = ifd + 2
        for tag, typ, n, value in entries:
            blob[position:position + 12] = struct.pack("<HHII", tag, typ, n, value)
            position += 12
        blob[position:position + 4] = struct.pack("<I", next_ifd)
        strip_off += strip_bytes
    return bytes(blob)

(out / "page.tiff").write_bytes(tiff([(255, 0, 0)], 30, 20))
(out / "pages.tif").write_bytes(tiff([(255, 0, 0), (0, 255, 0)], 30, 20))
`, [dir]);

function samplesOf(file, points) {
  const text = python(`
import json, sys, pymupdf
pix = pymupdf.Pixmap(sys.argv[1])
points = json.loads(sys.argv[2])
def sample(x, y):
    index = (y * pix.width + x) * pix.n
    return list(pix.samples[index:index + pix.n])
print(json.dumps({"w": pix.width, "h": pix.height, "samples": [sample(x, y) for x, y in points]}))
`, [file, JSON.stringify(points)]);
  return JSON.parse(text);
}

function sameSample(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const pngSession = openSession(readFileSync(join(dir, "card.png")), "id-card.png");
check(pngSession.outputFormat === "png" && pngSession.name === "id-card.png", "png opens as png");
check(pngSession.wordsForDisplay(0).words.length === 0, "a picture has no words");
check(pngSession.snapshot().saveName === "id-card-redacted.png", "png save name");
pngSession.addArea(0, 20, 15, 50, 45, null, "#0000ff");
const pngSaved = pngSession.exportCopy();
check(pngSaved.type === "image/png", "png save type");
writeFileSync(join(dir, "card-out.png"), pngSaved.bytes);
const pngOut = samplesOf(join(dir, "card-out.png"), [[30, 25], [2, 2], [70, 50], [19, 15], [50, 44]]);
const pngBefore = samplesOf(join(dir, "card.png"), [[2, 2], [70, 50], [19, 15], [50, 44]]);
check(pngOut.w === 80 && pngOut.h === 60, "png size stays 80 by 60");
check(sameSample(pngOut.samples[0], [0, 0, 255]), "png box is blue");
check(sameSample(pngOut.samples[1], pngBefore.samples[0]), "png corner stays");
check(sameSample(pngOut.samples[2], pngBefore.samples[1]), "png far pixel stays");
check(sameSample(pngOut.samples[3], pngBefore.samples[2]) && sameSample(pngOut.samples[4], pngBefore.samples[3]), "png edge pixels stay");
pngSession.close();

const alphaSession = openSession(readFileSync(join(dir, "overlay.png")), "overlay.png");
alphaSession.addArea(0, 0, 0, 8, 8, null, "#00ff00");
const alphaSaved = alphaSession.exportCopy();
writeFileSync(join(dir, "overlay-out.png"), alphaSaved.bytes);
const alphaOut = samplesOf(join(dir, "overlay-out.png"), [[2, 2], [20, 15]]);
const alphaBefore = samplesOf(join(dir, "overlay.png"), [[20, 15]]);
check(sameSample(alphaOut.samples[0], [0, 255, 0, 255]), "alpha png box is opaque green");
check(sameSample(alphaOut.samples[1], alphaBefore.samples[0]), "alpha png keeps untouched pixels");
alphaSession.close();

const jpegSession = openSession(readFileSync(join(dir, "badge.jpg")), "badge.JPEG");
check(jpegSession.kind === "jpeg" && jpegSession.name === "badge.jpeg", "jpeg name");
check(jpegSession.outputFormat === "jpeg" && jpegSession.snapshot().saveName === "badge-redacted.jpeg", "jpeg save name");
jpegSession.addArea(0, 18, 16, 52, 46, null, "#0000ff");
const jpegSaved = jpegSession.exportCopy();
check(jpegSaved.type === "image/jpeg" && jpegSaved.bytes[0] === 0xff && jpegSaved.bytes[1] === 0xd8, "jpeg save type");
writeFileSync(join(dir, "badge-out.jpg"), jpegSaved.bytes);
const jpegOut = samplesOf(join(dir, "badge-out.jpg"), [[32, 28], [4, 4]]);
check(jpegOut.samples[0][2] > 200 && jpegOut.samples[0][0] < 40 && jpegOut.samples[0][1] < 40, "jpeg box is blue");
check(jpegOut.samples[1][0] > 200 && jpegOut.samples[1][1] < 40 && jpegOut.samples[1][2] < 40, "jpeg outside stays red");
jpegSession.close();

const turned = openSession(readFileSync(join(dir, "turn.jpg")), "turn.jpg");
const turnedSize = turned.wordsForDisplay(0);
check(Math.round(turnedSize.width) === 40 && Math.round(turnedSize.height) === 60, "oriented jpeg page size");
turned.addArea(0, 0, 0, 12, 12, null, "#0000ff");
const turnedSaved = turned.exportCopy();
check(turnedSaved.type === "image/jpeg", "oriented jpeg stays jpeg");
writeFileSync(join(dir, "turn-out.jpg"), turnedSaved.bytes);
const turnedOut = samplesOf(join(dir, "turn-out.jpg"), [[2, 2]]);
check(turnedOut.w === 40 && turnedOut.h === 60, "oriented jpeg saves the picture you see");
check(turnedOut.samples[0][2] > 200 && turnedOut.samples[0][0] < 40, "oriented jpeg box is blue");
const greenLeft = python(`
import sys, pymupdf
pix = pymupdf.Pixmap(sys.argv[1])
found = False
for y in range(pix.height):
    for x in range(pix.width):
        index = (y * pix.width + x) * pix.n
        red, green, blue = pix.samples[index:index + 3]
        if green > 180 and red < 80:
            found = True
print("yes" if found else "no")
`, [join(dir, "turn-out.jpg")]).trim();
check(greenLeft === "yes", "oriented jpeg keeps the green corner");
turned.close();

const gifSession = openSession(readFileSync(join(dir, "still.gif")), "mark.gif");
check(gifSession.outputFormat === "png" && gifSession.snapshot().saveName === "mark-redacted.png", "gif saves as png");
gifSession.addArea(0, 0, 0, 4, 4, null, "#0000ff");
const gifSaved = gifSession.exportCopy();
check(gifSaved.type === "image/png" && gifSaved.bytes[0] === 0x89, "gif bytes are png");
gifSession.close();

let animated = false;
try {
  openSession(readFileSync(join(dir, "move.gif")), "move.gif");
} catch (error) {
  animated = error instanceof DocError && error.message.includes("Animated GIFs");
}
check(animated, "animated gif is refused");

let webp = false;
try {
  openSession(readFileSync(join(dir, "shot.webp")), "shot.webp");
} catch (error) {
  webp = error instanceof DocError && error.message.includes("WebP");
}
check(webp, "webp is refused");

const bmpSession = openSession(readFileSync(join(dir, "scan.bmp")), "scan.bmp");
check(bmpSession.outputFormat === "png", "bmp saves as png");
bmpSession.addArea(0, 2, 2, 10, 10, null, "#00ff00");
writeFileSync(join(dir, "scan-out.png"), bmpSession.exportCopy().bytes);
const bmpOut = samplesOf(join(dir, "scan-out.png"), [[4, 4], [16, 12]]);
check(sameSample(bmpOut.samples[0], [0, 255, 0]) && sameSample(bmpOut.samples[1], [255, 0, 0]), "bmp redaction");
bmpSession.close();

const oneTiff = openSession(readFileSync(join(dir, "page.tiff")), "page.tiff");
check(oneTiff.outputFormat === "png" && oneTiff.snapshot().saveName === "page-redacted.png", "one-page tiff saves as png");
oneTiff.addArea(0, 4, 4, 16, 14, null, "#0000ff");
writeFileSync(join(dir, "page-out.png"), oneTiff.exportCopy().bytes);
const tiffOut = samplesOf(join(dir, "page-out.png"), [[8, 8]]);
check(sameSample(tiffOut.samples[0], [0, 0, 255]), "tiff box is blue");
oneTiff.close();

const manyTiff = openSession(readFileSync(join(dir, "pages.tif")), "pages.tif");
check(manyTiff.pageCount === 2 && manyTiff.outputFormat === "pdf", "multipage tiff becomes a pdf");
check(manyTiff.snapshot().saveName === "pages-redacted.pdf", "multipage tiff save name");
manyTiff.addArea(0, 4, 4, 18, 16, null, "#0000ff");
manyTiff.addArea(1, 4, 4, 18, 16, null, "#0000ff");
writeFileSync(join(dir, "pages-out.pdf"), manyTiff.exportPdf());
const tiffPages = python(`
import sys, pymupdf
doc = pymupdf.open(sys.argv[1])
def sample(page, x, y):
    shot = page.get_pixmap(matrix=pymupdf.Matrix(1, 1), alpha=False)
    index = (y * shot.width + x) * shot.n
    return list(shot.samples[index:index + 3])
print(len(doc))
for page in doc:
    print(*sample(page, 8, 8), *sample(page, 26, 16))
`, [join(dir, "pages-out.pdf")]).trim().split("\n");
check(tiffPages[0] === "2", "multipage tiff keeps both pages");
check(tiffPages[1] === "0 0 255 255 0 0", "first tiff page redacts the red");
check(tiffPages[2] === "0 0 255 0 255 0", "second tiff page redacts the green");
manyTiff.close();

const backend = createBackend();
const request = createLocalRequest(backend);
const opened = await request("/api/open", {
  method: "POST",
  headers: { "X-Filename": encodeURIComponent("intake.pdf") },
  body: new Blob([readFileSync(join(dir, "form.pdf"))]),
});
check(opened.open && opened.name === "intake.pdf" && opened.pageCount === 2, "local open request");
const png = backend.render(0, 2, opened.docId);
check(png[0] === 0x89 && png[1] === 0x50, "page render is a png");
const saved = backend.save;
let saveRefused = false;
try {
  backend.save();
} catch (error) {
  saveRefused = error instanceof DocError;
}
check(saveRefused, "save request waits for a redaction");
void saved;
backend.close();

const page = readFileSync(join(root, "docs/index.html"), "utf8");
check(page.includes(">In Browser<"), "landing page has the browser button");
check(page.includes("PDF or a picture"), "landing page includes pictures");
check(page.includes("PNG, JPEG, GIF, BMP, and TIFF"), "landing page names the image types");
check(page.includes("file stays locally in browser"), "landing page has the local-file note");
check(!page.includes("dl-linux"), "linux download button is gone");
check(page.includes('href="app/index.html"'), "browser button opens the app");
check(page.includes('href="manifest.webmanifest"'), "landing page has a home-screen manifest");
check(page.includes('rel="apple-touch-icon" href="images/home-icon.png"'), "landing page home-screen icon is the shaded app icon");
const manifest = readFileSync(join(root, "docs/manifest.webmanifest"), "utf8");
check(manifest.includes('"src": "images/home-icon.png"'), "home-screen manifest uses the shaded app icon");
check(!manifest.includes("icon-180.png") && !manifest.includes('"src": "images/icon.png"'), "flat icon is not the home-screen icon");
check(manifest.includes('"start_url": "./"'), "landing page opens itself from the home screen");
const appPage = readFileSync(join(root, "docs/app/index.html"), "utf8");
const versionFile = readFileSync(join(root, "redactor/__init__.py"), "utf8");
const version = versionFile.match(/__version__ = "([^"]+)"/)[1];
check(appPage.includes(`Version ${version}`), "browser app shows the current version");
check(appPage.includes("Open a PDF or image"), "browser app opens a PDF or an image");
check(appPage.includes("image/png") && appPage.includes(".tiff"), "browser file picker accepts images");
check(appPage.includes('rel="icon" href="../images/icon.png"'), "browser app favicon is the app icon");
check(appPage.includes('href="manifest.webmanifest"'), "browser app has a home-screen manifest");
check(appPage.includes('rel="apple-touch-icon" href="../images/home-icon.png"'), "browser app home-screen icon is the shaded app icon");
const appManifest = readFileSync(join(root, "docs/app/manifest.webmanifest"), "utf8");
check(appManifest.includes('"src": "../images/home-icon.png"'), "browser app manifest uses the shaded app icon");
check(appManifest.includes('"start_url": "./"'), "browser app opens itself from the home screen");
check(!existsSync(join(root, "docs/apple-touch-icon.png")), "no flat touch icon at the site root");
check(!existsSync(join(root, "docs/images/icon-180.png")), "old flat home icon is gone");
const shade = execFileSync("python3", ["-c", [
  "from PIL import Image",
  "im = Image.open('docs/images/home-icon.png')",
  "edge, mid = im.getpixel((90, 2)), im.getpixel((90, 40))",
  "assert im.size == (180, 180) and im.mode == 'RGB'",
  "assert edge != mid",
  "assert abs(mid[0] - 246) < 8",
  "assert edge[0] < mid[0] - 8",
].join("\n")], { cwd: root, encoding: "utf8" });
check(shade === "", "home icon tile is cream and not a flat fill");

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log("all browser engine checks passed");
