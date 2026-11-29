// In-browser document engine. MuPDF (AGPL-3.0) renders pages and removes
// redacted content. The file stays in this tab.
import * as mupdf from "./vendor/mupdf.js";

const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 80_000_000;
const KNOWN_SUFFIXES = [".jpeg", ".tiff", ".png", ".jpg", ".gif", ".bmp", ".tif", ".pdf"];
const SOURCE_KIND = {
  ".pdf": "pdf",
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".gif": "gif",
  ".bmp": "bmp",
  ".tif": "tiff",
  ".tiff": "tiff",
};
const IMAGE_MAGIC = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
};

export class DocError extends Error {
  constructor(message) {
    super(message);
    this.name = "DocError";
  }
}

function suffixOf(name) {
  const lower = name.toLowerCase();
  for (const ext of KNOWN_SUFFIXES) {
    if (lower.endsWith(ext)) return ext;
  }
  return "";
}

function displayExtension(kind, suffix) {
  if (kind === "jpeg") return suffix === ".jpeg" ? ".jpeg" : ".jpg";
  if (kind === "tiff") return suffix === ".tiff" ? ".tiff" : ".tif";
  return { pdf: ".pdf", png: ".png", gif: ".gif", bmp: ".bmp" }[kind] || ".pdf";
}

function outputExtension(outputFormat, suffix) {
  if (outputFormat === "jpeg") return suffix === ".jpeg" ? ".jpeg" : ".jpg";
  if (outputFormat === "png") return ".png";
  return ".pdf";
}

export function safeFilename(name, kind) {
  const base = String(name || "").replaceAll("\\", "/").split("/").pop().trim();
  let cleaned = "";
  for (const character of base) {
    const code = character.codePointAt(0);
    if (code < 32 || code === 127 || '<>:"|?*'.includes(character)) continue;
    cleaned += character;
  }
  cleaned = cleaned.trim().replace(/^\.+|\.+$/g, "");
  const suffix = suffixOf(cleaned);
  const resolved = kind || SOURCE_KIND[suffix] || "pdf";
  let stem = suffix ? cleaned.slice(0, -suffix.length).trim().replace(/^\.+|\.+$/g, "") : cleaned;
  const ext = displayExtension(resolved, suffix);
  if (!stem) stem = ext === ".pdf" ? "document" : "image";
  return stem.slice(0, Math.max(0, 180 - ext.length)) + ext;
}

export function redactedFilename(name, outputFormat) {
  const suffix = suffixOf(String(name || ""));
  const sourceKind = SOURCE_KIND[suffix] || "pdf";
  const safe = safeFilename(name, sourceKind);
  const ext = suffixOf(safe);
  const stem = safe.slice(0, -ext.length);
  const format = outputFormat || (sourceKind === "gif" || sourceKind === "bmp" || sourceKind === "tiff" ? "png" : sourceKind);
  const outExt = outputExtension(format, ext);
  if (stem.toLowerCase().endsWith("-redacted")) return stem + outExt;
  return `${stem}-redacted${outExt}`;
}

export function normalizeColor(color) {
  if (typeof color !== "string") throw new DocError("Choose a block color.");
  let raw = color.trim();
  if (raw.startsWith("#")) raw = raw.slice(1);
  if (raw.length === 3) raw = raw.split("").map((character) => character + character).join("");
  if (raw.length !== 6 || /[^0-9a-fA-F]/.test(raw)) throw new DocError("Choose a color like #111111.");
  return `#${raw.toLowerCase()}`;
}

function colorToRgb(color) {
  const value = normalizeColor(color).slice(1);
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16) / 255);
}

function finite(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new DocError("That area is off the page.");
  return number;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function pdfNum(value) {
  return String(Math.round(value * 1000) / 1000);
}

function copyBytes(data) {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

function startsWithBytes(data, ...patterns) {
  return patterns.some((pattern) => {
    if (data.length < pattern.length) return false;
    for (let index = 0; index < pattern.length; index += 1) {
      if (data[index] !== pattern[index]) return false;
    }
    return true;
  });
}

export function sniffKind(data) {
  if (startsWithBytes(data, [0x25, 0x50, 0x44, 0x46])) return "pdf";
  if (startsWithBytes(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWithBytes(data, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWithBytes(data, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "gif";
  if (startsWithBytes(data, [0x42, 0x4d])) return "bmp";
  if (startsWithBytes(data, [0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a])) return "tiff";
  return null;
}

function isWebp(data) {
  return data.length >= 12 && startsWithBytes(data, [0x52, 0x49, 0x46, 0x46])
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50;
}

function skipGifSubblocks(data, index) {
  const limit = data.length;
  while (index < limit) {
    const size = data[index];
    index += 1 + size;
    if (size === 0) return index;
  }
  return index;
}

function gifIsAnimated(data) {
  if (data.length < 13 || !startsWithBytes(data, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return false;
  }
  let index = 13;
  if (data[10] & 0x80) index += 3 * (1 << ((data[10] & 0x07) + 1));
  let frames = 0;
  const limit = data.length;
  while (index < limit) {
    const marker = data[index];
    if (marker === 0x3b) return false;
    if (marker === 0x21) {
      if (index + 2 > limit) return false;
      index += 2;
      index = skipGifSubblocks(data, index);
      continue;
    }
    if (marker !== 0x2c) return false;
    frames += 1;
    if (frames > 1) return true;
    if (index + 10 > limit) return false;
    const packed = data[index + 9];
    index += 10;
    if (packed & 0x80) index += 3 * (1 << ((packed & 0x07) + 1));
    if (index >= limit) return false;
    index += 1;
    index = skipGifSubblocks(data, index);
  }
  return false;
}

function isUpright(matrix) {
  if (!matrix || matrix.length < 6) return false;
  const [a, b, c, d, e, f] = matrix;
  return Math.abs(b) < 0.01 && Math.abs(c) < 0.01 && a > 0 && d > 0 && Math.abs(e) < 0.01 && Math.abs(f) < 0.01;
}

function usesAlpha(pix) {
  if (!pix.getAlpha()) return false;
  const samples = pix.getPixels();
  const step = pix.getNumberOfComponents();
  for (let index = step - 1; index < samples.length; index += step) {
    if (samples[index] !== 255) return true;
  }
  return false;
}

function dropAlpha(pix) {
  const width = pix.getWidth();
  const height = pix.getHeight();
  const components = pix.getNumberOfComponents();
  const colorComponents = components - 1;
  const colorspace = colorComponents === 1 ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
  const stripped = new mupdf.Pixmap(colorspace, [0, 0, width, height], false);
  const source = pix.getPixels();
  const target = stripped.getPixels();
  const sourceStride = pix.getStride();
  const targetStride = stripped.getStride();
  const targetComponents = stripped.getNumberOfComponents();
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = y * sourceStride + x * components;
      const to = y * targetStride + x * targetComponents;
      for (let channel = 0; channel < targetComponents; channel += 1) target[to + channel] = source[from + channel];
    }
  }
  return stripped;
}

function normalizePixmap(pix) {
  let current = pix;
  if (current.getNumberOfComponents() === 4 && !current.getAlpha()) {
    const converted = current.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
    current.destroy();
    current = converted;
  }
  if (usesAlpha(current) === false && current.getAlpha()) {
    const stripped = dropAlpha(current);
    current.destroy();
    current = stripped;
  }
  if (current.getWidth() < 1 || current.getHeight() < 1) {
    current.destroy();
    throw new DocError("This image has no pages.");
  }
  if (current.getWidth() * current.getHeight() > MAX_IMAGE_PIXELS) {
    current.destroy();
    throw new DocError("This image is too large to open.");
  }
  return current;
}

function pixmapForPage(page, kind) {
  const bounds = page.getBounds();
  const pageWidth = bounds[2] - bounds[0];
  const pageHeight = bounds[3] - bounds[1];
  if (pageWidth <= 0 || pageHeight <= 0) throw new DocError("This image has no pages.");
  let image = null;
  let matrix = null;
  const structured = page.toStructuredText("preserve-images");
  try {
    structured.walk({
      onImageBlock(_bbox, transform, blockImage) {
        if (image) return;
        image = blockImage;
        matrix = transform;
      },
    });
  } finally {
    structured.destroy();
  }
  if (image && isUpright(matrix)) {
    const pix = image.toPixmap();
    if (pix.getWidth() >= 1 && pix.getHeight() >= 1) return pix;
    pix.destroy();
  }
  let width = Math.max(1, Math.round(pageWidth));
  let height = Math.max(1, Math.round(pageHeight));
  let alpha = false;
  if (image) {
    if (isUpright(matrix)) {
      width = image.getWidth();
      height = image.getHeight();
    } else {
      const xres = image.getXResolution() || 72;
      const yres = image.getYResolution() || xres;
      width = Math.max(1, Math.round(pageWidth * xres / 72));
      height = Math.max(1, Math.round(pageHeight * yres / 72));
    }
    alpha = kind !== "jpeg";
  }
  return page.toPixmap(
    mupdf.Matrix.scale(width / pageWidth, height / pageHeight),
    mupdf.ColorSpace.DeviceRGB,
    alpha,
  );
}

function pdfFromPixmaps(pixmaps) {
  const pdf = new mupdf.PDFDocument();
  try {
    for (const pix of pixmaps) {
      const width = pix.getWidth();
      const height = pix.getHeight();
      const image = new mupdf.Image(pix);
      const ref = pdf.addImage(image);
      image.destroy();
      const page = pdf.addPage(
        [0, 0, width, height],
        0,
        { XObject: { Im0: ref } },
        `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q\n`,
      );
      pdf.insertPage(-1, page);
    }
  } catch (error) {
    pdf.destroy();
    throw error;
  }
  if (pdf.countPages() < 1) {
    pdf.destroy();
    throw new DocError("This image has no pages.");
  }
  return pdf;
}

function duplicatePixmap(pix) {
  const alpha = Boolean(pix.getAlpha());
  const colorspace = pix.getColorSpace() || mupdf.ColorSpace.DeviceRGB;
  const width = pix.getWidth();
  const height = pix.getHeight();
  const copy = new mupdf.Pixmap(colorspace, [0, 0, width, height], alpha);
  const source = pix.getPixels();
  const target = copy.getPixels();
  const components = pix.getNumberOfComponents();
  const sourceStride = pix.getStride();
  const targetStride = copy.getStride();
  if (components === copy.getNumberOfComponents() && sourceStride === targetStride) {
    target.set(source);
    return copy;
  }
  for (let y = 0; y < height; y += 1) {
    target.set(source.subarray(y * sourceStride, y * sourceStride + width * components), y * targetStride);
  }
  return copy;
}

function pixelBytes(components, alpha, rgb) {
  const [red, green, blue] = rgb;
  const tone = Math.round(0.2126 * red + 0.7152 * green + 0.0722 * blue);
  if (components === 1) return [tone];
  if (components === 2) return [tone, 255];
  if (alpha) return [red, green, blue, 255];
  return [red, green, blue];
}

function paintRect(pix, rect, color) {
  const width = pix.getWidth();
  const height = pix.getHeight();
  const x0 = Math.max(rect.x0, 0);
  const y0 = Math.max(rect.y0, 0);
  const x1 = Math.min(rect.x1, width);
  const y1 = Math.min(rect.y1, height);
  if (x1 - x0 < 0.4 || y1 - y0 < 0.4) return;
  const left = Math.max(0, Math.min(width, Math.floor(x0)));
  const top = Math.max(0, Math.min(height, Math.floor(y0)));
  const right = Math.max(0, Math.min(width, Math.ceil(x1)));
  const bottom = Math.max(0, Math.min(height, Math.ceil(y1)));
  if (right <= left || bottom <= top) return;
  const components = pix.getNumberOfComponents();
  const stride = pix.getStride();
  const pixel = pixelBytes(components, Boolean(pix.getAlpha()), colorToRgb(color).map((channel) => Math.round(channel * 255)));
  const samples = pix.getPixels();
  for (let y = top; y < bottom; y += 1) {
    let index = y * stride + left * components;
    for (let x = left; x < right; x += 1) {
      for (let channel = 0; channel < components; channel += 1) samples[index + channel] = pixel[channel];
      index += components;
    }
  }
}

function openPdf(bytes) {
  let doc;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    throw new DocError("This file couldn't be opened. Choose a PDF or an image.");
  }
  if (doc.needsPassword() && !doc.authenticatePassword("")) {
    doc.destroy();
    throw new DocError("This PDF is password-protected.");
  }
  if (!doc.isPDF()) {
    doc.destroy();
    throw new DocError("This file couldn't be opened. Choose a PDF or an image.");
  }
  const pdf = doc.asPDF();
  if (!pdf || pdf.countPages() < 1) {
    doc.destroy();
    throw new DocError("This PDF has no pages.");
  }
  return pdf;
}

function geometryOf(page) {
  const bounds = page.getBounds();
  return {
    originX: bounds[0],
    originY: bounds[1],
    width: bounds[2] - bounds[0],
    height: bounds[3] - bounds[1],
  };
}

function extractWords(page, geometry) {
  const structured = page.toStructuredText("preserve-whitespace");
  const words = [];
  let current = null;
  const push = () => {
    if (!current) return;
    words.push(current);
    current = null;
  };
  try {
    structured.walk({
      onChar(character, _origin, _font, _size, quad) {
        if (!character || /\s/.test(character)) {
          push();
          return;
        }
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        const box = {
          x0: Math.min(...xs) - geometry.originX,
          y0: Math.min(...ys) - geometry.originY,
          x1: Math.max(...xs) - geometry.originX,
          y1: Math.max(...ys) - geometry.originY,
        };
        if (!current) {
          current = { text: character, ...box };
          return;
        }
        current.text += character;
        current.x0 = Math.min(current.x0, box.x0);
        current.y0 = Math.min(current.y0, box.y0);
        current.x1 = Math.max(current.x1, box.x1);
        current.y1 = Math.max(current.y1, box.y1);
      },
      endLine() {
        push();
      },
    });
    push();
  } finally {
    structured.destroy();
  }
  return words;
}

function intersectionArea(a, b) {
  const width = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const height = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return width * height;
}

function rectArea(rect) {
  return Math.max(0, rect.x1 - rect.x0) * Math.max(0, rect.y1 - rect.y0);
}

function appendFills(doc, page, fills) {
  if (fills.length === 0) return;
  const commands = ["q"];
  for (const fill of fills) {
    const x = Math.min(fill.rect[0], fill.rect[2]);
    const y = Math.min(fill.rect[1], fill.rect[3]);
    const width = Math.abs(fill.rect[2] - fill.rect[0]);
    const height = Math.abs(fill.rect[3] - fill.rect[1]);
    if (width < 0.2 || height < 0.2) continue;
    commands.push(`${fill.rgb.map(pdfNum).join(" ")} rg ${pdfNum(x)} ${pdfNum(y)} ${pdfNum(width)} ${pdfNum(height)} re f`);
  }
  commands.push("Q");
  if (commands.length === 2) return;
  const stream = doc.addStream(`${commands.join("\n")}\n`);
  const pageObject = page.getObject();
  const contents = pageObject.get("Contents");
  const array = doc.newArray();
  if (contents && contents.isArray()) {
    for (let index = 0; index < contents.length; index += 1) array.push(contents.get(index));
  } else if (contents && !contents.isNull()) {
    array.push(contents);
  }
  array.push(stream);
  pageObject.put("Contents", array);
}

function scrubMetadata(doc, needles) {
  const keys = [
    "info:Title",
    "info:Author",
    "info:Subject",
    "info:Keywords",
    "info:Creator",
    "info:Producer",
    "info:CreationDate",
    "info:ModDate",
  ];
  for (const key of keys) {
    const value = doc.getMetaData(key);
    if (value && needles.some((needle) => value.includes(needle))) doc.setMetaData(key, "");
  }
  try {
    const info = doc.getTrailer().get("Info");
    if (info && !info.isNull() && info.isDictionary()) {
      const resolved = info.resolve();
      const names = [];
      resolved.forEach((_value, key) => names.push(String(key)));
      for (const key of names) {
        let text = "";
        try {
          text = resolved.get(key).asString();
        } catch {
          text = "";
        }
        if (text && needles.some((needle) => text.includes(needle))) doc.setMetaData(`info:${key}`, "");
      }
    }
  } catch {
    // Metadata that cannot be read stays as it is.
  }
  try {
    const root = doc.getTrailer().get("Root").resolve();
    const metadata = root.get("Metadata");
    if (metadata && !metadata.isNull() && metadata.isStream()) {
      const xml = metadata.readStream().asString();
      if (needles.some((needle) => xml.includes(needle))) root.delete("Metadata");
    }
  } catch {
    // No XMP metadata to remove.
  }
}

function scrubOutline(doc, needles) {
  const outline = doc.loadOutline();
  if (!outline || outline.length === 0) return;
  const iterator = doc.outlineIterator();
  const visit = () => {
    for (;;) {
      const item = iterator.item();
      if (item && item.title && needles.some((needle) => item.title.includes(needle))) {
        iterator.update({ title: "Redacted", uri: item.uri, open: Boolean(item.open) });
      }
      if (iterator.down() === 0) {
        visit();
        iterator.up();
      }
      if (iterator.next() !== 0) break;
    }
  };
  try {
    visit();
  } catch {
    // An outline that cannot be rewritten is left in place.
  } finally {
    iterator.destroy();
  }
}

export class BrowserSession {
  constructor(bytes, name) {
    if (!bytes || bytes.byteLength === 0) throw new DocError("This file is empty.");
    if (bytes.byteLength > MAX_PDF_BYTES) throw new DocError("This file is larger than 100 MB.");
    this.data = copyBytes(bytes);
    if (isWebp(this.data)) {
      throw new DocError("WebP images aren't supported. Save the picture as a PNG or JPEG first.");
    }
    const kind = sniffKind(this.data);
    this.docId = crypto.randomUUID().replaceAll("-", "");
    this.redactions = [];
    this.pages = new Map();
    this.wordCache = new Map();
    this.pixmap = null;
    if (kind === "png" || kind === "jpeg" || kind === "gif" || kind === "bmp" || kind === "tiff") {
      this.kind = kind;
      this.openImage(name);
      return;
    }
    this.kind = "pdf";
    this.outputFormat = "pdf";
    this.doc = openPdf(this.data);
    this.name = safeFilename(name, "pdf");
  }

  openImage(name) {
    if (this.kind === "gif" && gifIsAnimated(this.data)) {
      throw new DocError("Animated GIFs aren't supported. Open a still image.");
    }
    let source;
    try {
      source = mupdf.Document.openDocument(this.data, IMAGE_MAGIC[this.kind]);
    } catch {
      throw new DocError("This file couldn't be opened. Choose a PDF or an image.");
    }
    const pixmaps = [];
    try {
      if (source.countPages() < 1) throw new DocError("This image has no pages.");
      for (let index = 0; index < source.countPages(); index += 1) {
        const page = source.loadPage(index);
        try {
          pixmaps.push(normalizePixmap(pixmapForPage(page, this.kind)));
        } finally {
          page.destroy();
        }
      }
    } catch (error) {
      for (const pix of pixmaps) pix.destroy();
      throw error instanceof DocError ? error : new DocError("This file couldn't be opened. Choose a PDF or an image.");
    } finally {
      source.destroy();
    }
    try {
      this.doc = pdfFromPixmaps(pixmaps);
    } catch (error) {
      for (const pix of pixmaps) pix.destroy();
      throw error instanceof DocError ? error : new DocError("This file couldn't be opened. Choose a PDF or an image.");
    }
    if (pixmaps.length === 1) {
      this.pixmap = pixmaps[0];
      this.outputFormat = this.kind === "jpeg" ? "jpeg" : "png";
    } else {
      for (const pix of pixmaps) pix.destroy();
      this.outputFormat = "pdf";
    }
    this.name = safeFilename(name, this.kind);
  }

  close() {
    for (const page of this.pages.values()) page.destroy();
    this.pages.clear();
    if (this.pixmap) {
      this.pixmap.destroy();
      this.pixmap = null;
    }
    if (this.doc) this.doc.destroy();
  }

  get pageCount() {
    return this.doc.countPages();
  }

  page(index) {
    this.assertPage(index);
    let page = this.pages.get(index);
    if (!page) {
      page = this.doc.loadPage(index);
      this.pages.set(index, page);
    }
    return page;
  }

  assertPage(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.doc.countPages()) {
      throw new DocError("That page is not in this file.");
    }
  }

  geometry(index) {
    return geometryOf(this.page(index));
  }

  words(index) {
    this.assertPage(index);
    let words = this.wordCache.get(index);
    if (!words) {
      words = extractWords(this.page(index), this.geometry(index));
      this.wordCache.set(index, words);
    }
    return words;
  }

  wordsForDisplay(index) {
    const geometry = this.geometry(index);
    return {
      width: round3(geometry.width),
      height: round3(geometry.height),
      words: this.words(index).map((word, position) => ({
        i: position,
        text: word.text,
        x0: round3(word.x0),
        y0: round3(word.y0),
        x1: round3(word.x1),
        y1: round3(word.y1),
      })),
    };
  }

  renderPng(index, scale, docId) {
    if (docId && docId !== this.docId) throw new DocError("Open the PDF again.");
    const geometry = this.geometry(index);
    let zoom = Number(scale);
    if (!Number.isFinite(zoom)) zoom = 2;
    zoom = Math.max(0.5, Math.min(zoom, 3));
    const area = geometry.width * geometry.height;
    if (area > 0 && area * zoom * zoom > 12_000_000) zoom = Math.sqrt(12_000_000 / area);
    const pixmap = this.page(index).toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceRGB, false);
    try {
      return copyBytes(pixmap.asPNG());
    } finally {
      pixmap.destroy();
    }
  }

  clipRect(index, x0, y0, x1, y1) {
    const geometry = this.geometry(index);
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const right = Math.max(x0, x1);
    const bottom = Math.max(y0, y1);
    const clipped = {
      x0: Math.max(0, left),
      y0: Math.max(0, top),
      x1: Math.min(geometry.width, right),
      y1: Math.min(geometry.height, bottom),
    };
    if (clipped.x1 - clipped.x0 < 0.4 || clipped.y1 - clipped.y0 < 0.4) {
      const outside = right <= 0 || bottom <= 0 || left >= geometry.width || top >= geometry.height;
      throw new DocError(outside ? "That area is outside the page." : "That area is too small to redact.");
    }
    return clipped;
  }

  covered(index, rect) {
    const area = rectArea(rect);
    if (area <= 0) return false;
    return this.redactions.some((item) => {
      if (item.page !== index) return false;
      return intersectionArea(rect, item) >= area * 0.6;
    });
  }

  nearlySame(index, rect) {
    return this.redactions.find((item) => (
      item.page === index
      && Math.abs(item.x0 - rect.x0) < 0.6
      && Math.abs(item.y0 - rect.y0) < 0.6
      && Math.abs(item.x1 - rect.x1) < 0.6
      && Math.abs(item.y1 - rect.y1) < 0.6
    )) || null;
  }

  label(text) {
    if (typeof text !== "string") return null;
    const trimmed = text.trim();
    return trimmed ? trimmed.slice(0, 200) : null;
  }

  addArea(page, x0, y0, x1, y1, text, color) {
    this.assertPage(page);
    const rect = this.clipRect(page, finite(x0), finite(y0), finite(x1), finite(y1));
    const marked = this.label(text);
    const existing = this.nearlySame(page, rect);
    if (existing) return { remaining: this.remainingMatches(marked) };
    this.redactions.push({
      id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
      page,
      ...rect,
      text: marked,
      color: normalizeColor(color),
    });
    return { remaining: this.remainingMatches(marked) };
  }

  remainingMatches(text) {
    if (!text) return 0;
    return this.uncoveredMatches(text).length;
  }

  uncoveredMatches(text) {
    const matches = [];
    for (let index = 0; index < this.pageCount; index += 1) {
      for (const word of this.words(index)) {
        if (word.text !== text || this.covered(index, word)) continue;
        matches.push({ page: index, rect: word });
      }
    }
    return matches;
  }

  redactAll(text, color) {
    const marked = this.label(text);
    if (!marked) throw new DocError("There is no text to redact.");
    const fill = normalizeColor(color);
    const matches = this.uncoveredMatches(marked);
    for (const match of matches) {
      this.redactions.push({
        id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
        page: match.page,
        x0: match.rect.x0,
        y0: match.rect.y0,
        x1: match.rect.x1,
        y1: match.rect.y1,
        text: marked,
        color: fill,
      });
    }
    return matches.length;
  }

  remove(id) {
    const before = this.redactions.length;
    this.redactions = this.redactions.filter((item) => item.id !== id);
    if (this.redactions.length === before) throw new DocError("That redaction is already gone.");
  }

  removeText(text) {
    const marked = this.label(text);
    if (!marked) throw new DocError("That redaction is already gone.");
    const before = this.redactions.length;
    this.redactions = this.redactions.filter((item) => item.text !== marked);
    if (this.redactions.length === before) throw new DocError("That redaction is already gone.");
  }

  stringSummary() {
    const order = [];
    const counts = new Map();
    const colors = new Map();
    for (const item of this.redactions) {
      if (!item.text) continue;
      counts.set(item.text, (counts.get(item.text) || 0) + 1);
      colors.set(item.text, item.color);
      const existing = order.indexOf(item.text);
      if (existing !== -1) order.splice(existing, 1);
      order.push(item.text);
    }
    return order.reverse().map((text) => ({
      text,
      count: counts.get(text),
      remaining: this.remainingMatches(text),
      color: colors.get(text),
    }));
  }

  publicRedactions() {
    return this.redactions.map((item) => ({
      id: item.id,
      page: item.page,
      x0: round3(item.x0),
      y0: round3(item.y0),
      x1: round3(item.x1),
      y1: round3(item.y1),
      text: item.text,
      color: item.color,
    }));
  }

  activity() {
    return { redactions: this.publicRedactions(), strings: this.stringSummary() };
  }

  snapshot() {
    return {
      open: true,
      docId: this.docId,
      name: this.name,
      pageCount: this.pageCount,
      format: this.outputFormat,
      saveName: redactedFilename(this.name, this.outputFormat),
      ...this.activity(),
    };
  }

  reopen() {
    if (this.kind === "pdf") return openPdf(this.data);
    return openPdf(copyBytes(this.doc.saveToBuffer().asUint8Array()));
  }

  exportCopy() {
    if (this.outputFormat === "png") return { bytes: this.exportImage(), type: "image/png" };
    if (this.outputFormat === "jpeg") return { bytes: this.exportImage(), type: "image/jpeg" };
    return { bytes: this.exportPdf(), type: "application/pdf" };
  }

  exportImage() {
    if (!this.pixmap) throw new DocError("The copy couldn't be saved.");
    if (this.redactions.length === 0) throw new DocError("Redact something before saving a copy.");
    const pix = duplicatePixmap(this.pixmap);
    let encoded = pix;
    try {
      for (const item of this.redactions) {
        if (item.page !== 0) continue;
        paintRect(pix, item, item.color);
      }
      if (this.outputFormat === "jpeg") {
        if (encoded.getAlpha()) {
          const stripped = dropAlpha(encoded);
          if (encoded !== pix) encoded.destroy();
          encoded = stripped;
        }
        if (encoded.getNumberOfComponents() !== 1 && encoded.getNumberOfComponents() !== 3) {
          const rgb = encoded.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
          if (encoded !== pix) encoded.destroy();
          encoded = rgb;
        }
        return copyBytes(encoded.asJPEG(95, false));
      }
      return copyBytes(encoded.asPNG());
    } catch (error) {
      if (error instanceof DocError) throw error;
      throw new DocError("The copy couldn't be saved.");
    } finally {
      if (encoded !== pix) encoded.destroy();
      pix.destroy();
    }
  }

  exportPdf() {
    if (this.redactions.length === 0) throw new DocError("Redact something before saving a copy.");
    const copy = this.reopen();
    try {
      const grouped = new Map();
      for (const item of this.redactions) {
        const list = grouped.get(item.page) || [];
        list.push(item);
        grouped.set(item.page, list);
      }
      for (const [index, items] of grouped) {
        const page = copy.loadPage(index);
        try {
          const geometry = geometryOf(page);
          const fills = [];
          for (const item of items) {
            const annot = page.createAnnotation("Redact");
            annot.setRect([
              item.x0 + geometry.originX,
              item.y0 + geometry.originY,
              item.x1 + geometry.originX,
              item.y1 + geometry.originY,
            ]);
            const stored = annot.getObject().resolve().get("Rect");
            if (!stored || stored.length !== 4) continue;
            const rect = [0, 1, 2, 3].map((part) => stored.get(part).asNumber());
            fills.push({ rect, rgb: colorToRgb(item.color) });
          }
          page.applyRedactions(
            false,
            mupdf.PDFPage.REDACT_IMAGE_PIXELS,
            mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
            mupdf.PDFPage.REDACT_TEXT_REMOVE,
          );
          appendFills(copy, page, fills);
        } finally {
          page.destroy();
        }
      }
      const needles = this.redactions.map((item) => item.text).filter((text) => text && text.length >= 4);
      if (needles.length > 0) {
        scrubMetadata(copy, needles);
        scrubOutline(copy, needles);
      }
      return copyBytes(copy.saveToBuffer("garbage=4,compress=yes,clean=yes").asUint8Array());
    } catch (error) {
      if (error instanceof DocError) throw error;
      throw new DocError("The copy couldn't be saved.");
    } finally {
      copy.destroy();
    }
  }
}

export function openSession(bytes, name) {
  return new BrowserSession(bytes, name);
}

export function createBackend() {
  let session = null;
  const requireSession = () => {
    if (!session) throw new DocError("Open a file first.");
    return session;
  };
  return {
    snapshot() {
      return session ? session.snapshot() : { open: false };
    },
    open(bytes, name) {
      const next = openSession(bytes, name);
      if (session) session.close();
      session = next;
      return session.snapshot();
    },
    words(page) {
      return requireSession().wordsForDisplay(page);
    },
    render(page, scale, docId) {
      return requireSession().renderPng(page, scale, docId);
    },
    addArea(payload) {
      const current = requireSession();
      const page = payloadPage(payload);
      const result = current.addArea(page, payload.x0, payload.y0, payload.x1, payload.y1, payload.text, payload.color);
      return { remaining: result.remaining, ...current.activity() };
    },
    redactAll(payload) {
      const current = requireSession();
      const added = current.redactAll(payload.text, payload.color);
      return { added, ...current.activity() };
    },
    undo(id) {
      const current = requireSession();
      current.remove(id);
      return current.activity();
    },
    undoText(text) {
      const current = requireSession();
      current.removeText(text);
      return current.activity();
    },
    save() {
      const current = requireSession();
      const saved = current.exportCopy();
      return {
        bytes: saved.bytes,
        name: redactedFilename(current.name, current.outputFormat),
        type: saved.type,
      };
    },
    close() {
      if (session) session.close();
      session = null;
    },
  };
}

function payloadPage(payload) {
  const page = payload && payload.page;
  if (typeof page !== "number" || !Number.isInteger(page)) throw new DocError("That page is not in this file.");
  return page;
}

function jsonBody(options) {
  try {
    const payload = JSON.parse(options.body || "{}");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new DocError("That redaction couldn't be read.");
    }
    return payload;
  } catch (error) {
    if (error instanceof DocError) throw error;
    throw new DocError("That redaction couldn't be read.");
  }
}

export function createLocalRequest(backend) {
  return async function request(url, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const path = String(url || "").split("?")[0];
    const parts = path.split("/").filter(Boolean);
    if (method === "GET" && path === "/api/session") return backend.snapshot();
    if (method === "POST" && path === "/api/open") {
      const body = options.body;
      if (!body) throw new DocError("The upload was incomplete.");
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(await body.arrayBuffer());
      const headers = options.headers || {};
      const rawName = headers["X-Filename"] || headers["x-filename"] || "";
      const name = rawName ? decodeURIComponent(rawName) : "document.pdf";
      return backend.open(bytes, name);
    }
    if (method === "GET" && parts.length === 4 && parts[0] === "api" && parts[1] === "pages" && parts[3] === "words") {
      const page = Number(parts[2]);
      if (!Number.isInteger(page)) throw new DocError("That page is not in this file.");
      return backend.words(page);
    }
    if (method === "POST" && path === "/api/redactions") return backend.addArea(jsonBody(options));
    if (method === "POST" && path === "/api/redactions/all") return backend.redactAll(jsonBody(options));
    if (method === "POST" && path === "/api/redactions/undo") return backend.undoText(String(jsonBody(options).text || ""));
    if (method === "DELETE" && parts.length === 3 && parts[0] === "api" && parts[1] === "redactions") {
      return backend.undo(decodeURIComponent(parts[2]));
    }
    throw new DocError("That page isn't part of PDF Redactor.");
  };
}
