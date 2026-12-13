import type { Plugin } from 'vite';

/**
 * PDF.js 6.5.438 exposes the marked-content ID but drops the inline ActualText from the same
 * dictionary (mozilla/pdf.js#12237). Retain short, direct replacement strings for complex glyphs.
 * This only changes getTextContent({includeMarkedContent:true}), never the renderer or PDF data.
 * Revisit on upgrades. Patch the readable module before normal bundling and fail on upstream drift.
 */
export function markedContentText(code: string): string {
  const marker = 'const mcid = args[1] instanceof Dict ? args[1].get("MCID") : null;';
  const property = 'type: "beginMarkedContentProps",';
  if (!code.includes('stringToPDFString(') || code.split(marker).length !== 2 || code.split(property).length !== 2) {
    throw new Error('Review PDF.js marked-content handling before upgrading the PDF worker.');
  }
  return code.replace(marker, marker + `
    const replacement = args[1] instanceof Dict ? args[1].getRaw("ActualText") : null;`)
    .replace(property, property + `
      actualText: typeof replacement === "string" && replacement.length <= 128 ? stringToPDFString(replacement) : null,`);
}

/**
 * A PDF editor can move or compress the package and discard our index. Identify the current name-tree
 * stream in PDF.js, without calling getAttachmentContent (which inflates an arbitrary stream without
 * a size limit). Only a direct file range, optionally decrypted and/or Flate encoded, is accepted.
 * The application worker handles Flate with a strict output budget. Never unwrap nested filters.
 */
export function attachmentRange(code: string): string {
  const start = 'let attachments = null;';
  const marker = '(attachments ??= new Map()).set(stringToPDFString(key, true), new FileSpec(value).serializable);';
  if (code.split(start).length !== 2 || code.split(marker).length !== 2 ||
    !['class Stream extends BaseStream', 'class DecryptStream extends DecodeStream', 'class FlateStream extends DecodeStream',
      'static pickPlatformItem(dict, raw = false)'].every((name) => code.includes(name))) {
    throw new Error('Review PDF.js file streams before upgrading the PDF worker.');
  }
  return code.replace(start, start + ' let liveprintSeen = false;').replace(marker, `
    const file = new FileSpec(value).serializable;
    if (file.rawFilename === "liveprint.zip") {
      file.liveprint = null;
      if (!liveprintSeen) {
        liveprintSeen = true;
        const content = FileSpec.pickPlatformItem(value.get("EF"));
        const flate = content instanceof FlateStream;
        const encoded = flate ? content.stream : content;
        const locked = encoded instanceof DecryptStream;
        const raw = locked ? encoded.stream : encoded;
        const pdf = this.xref.stream;
        if (raw instanceof Stream && raw.bytes.buffer === pdf.bytes.buffer &&
            raw.bytes.byteOffset === pdf.bytes.byteOffset && raw.start >= 0 &&
            raw.length > 0 && raw.end <= pdf.bytes.length) {
          const range = { from: raw.start, length: raw.length, flate };
          if (locked) {
            encoded.reset();
            range.decrypted = encoded.getBytes();
          }
          file.liveprint = range;
        }
      }
    }
    (attachments ??= new Map()).set(stringToPDFString(key, true), file);`);
}

/** Mark actual /V values before PDF.js falls back to default values or XFA data for display. */
export function storedAnswers(code: string): string {
  const marker = 'data.fieldValue = this._decodeFormValue(fieldValue);';
  if (code.split(marker).length !== 2) throw new Error('Review PDF.js form values before upgrading the PDF worker.');
  return code.replace(marker, marker + ' data.hasStoredValue = fieldValue != null;');
}

/** Tables can lose their entire header subtree across a page break. Their
 * indirect object number stays stable. Text decorations and baseline shifts
 * in a tagged Span are also lost if only the glyph coordinates are used. */
export function structureProperties(code: string): string {
  const marker = 'obj.role = node.role;';
  const attributes = 'for (const a of node.attributes) {';
  if ([marker, attributes].some((part) => code.split(part).length !== 2)) {
    throw new Error('Review PDF.js structure trees before upgrading the PDF worker.');
  }
  return code.replace(marker, marker + ' if (obj.role === "Table" && node.dict.objId) obj.tableRef = node.dict.objId;')
    .replace(attributes, attributes + `
      if ((obj.role === "Span" || obj.role === "span") && isName(a.getRaw("O"), "Layout")) {
        const shift = a.getRaw("BaselineShift"), line = a.getRaw("TextDecorationType");
        if (Number.isFinite(shift) && shift !== 0) obj.script = shift > 0 ? "sup" : "sub";
        if (isName(line, "Underline")) obj.underline = true;
        if (isName(line, "LineThrough")) obj.strike = true;
        const rgb = a.getRaw("BackgroundColor");
        if (Array.isArray(rgb) && rgb.length === 3 && rgb.every(Number.isFinite) &&
            rgb[0] > 0.9 && rgb[1] > 0.85 && rgb[2] < 0.3) obj.highlight = true;
      }`);
}

/**
 * A marked Form XObject has its own MCID space, even if it is only drawn once.
 * Associate each text and image with its actual stream. Record only the forms
 * visited by the text evaluator, never enumerate or open unused resources.
 */
export function markedStreams(code: string): string {
  const formArgs = 'const args = [f32matrix, !group && f32bbox || null];';
  const extract = 'return partialEvaluator.getTextContent({';
  const text = 'sink ??= textSinkWrapper(null);\n    const objId = stream.dict?.objId;';
  const textId = '`p${kid.pageObjId}_mc${kid.mcid}`';
  const changes = [
    [formArgs, formArgs + `
      args.push(dict.objId && Number.isInteger(dict.getRaw("StructParents")) ? dict.objId : null);`],
    [extract, `partialEvaluator.markedStreams = this.markedStreams ??= new Set();
    ` + extract],
    [text, text + `
      const structId = prevRefs && objId ? stream.dict.getRaw("StructParents") : null;
      const markedForm = Number.isInteger(structId);
      if (markedForm && this.markedStreams?.size < 256) this.markedStreams.add(structId);`],
    ['Number.isInteger(mcid) ? `${self.idFactory.getPageObjId()}_mc${mcid}`',
      'Number.isInteger(mcid) && (!prevRefs || markedForm) ? `${markedForm ? "p" + objId : self.idFactory.getPageObjId()}_mc${mcid}`'],
    ['tree.parse(this.ref);', 'tree.parse(this.ref, this.markedStreams);'],
    ['  parse(pageRef) {', '  parse(pageRef, markedStreams) {'],
    ['if (!Number.isInteger(id) && !ids) {', 'if (!Number.isInteger(id) && !ids && !markedStreams?.size) {'],
    ['if (Number.isInteger(id)) {\n      const parentArray = parentTree.get(id);', `
      let formParents = 0;
      for (const index of new Set([id, ...(markedStreams || [])])) {
        if (!Number.isInteger(index)) continue;
        const parentArray = parentTree.get(index);
        if (index !== id && Array.isArray(parentArray) && (formParents += parentArray.length) > 50000) break;`],
    [textId, '`p${kid.refObjId || kid.pageObjId}_mc${kid.mcid}`'],
  ] as const;
  for (const [before, after] of changes) {
    if (code.split(before).length !== 2) throw new Error('Review PDF.js marked Form streams before upgrading the PDF worker.');
    code = code.replace(before, after);
  }
  return code;
}

/**
 * getStructTree normally decodes every Formula's MathML attachment in full. Retain small
 * unfiltered strings and direct Flate streams only. Leave decompression to the reader,
 * where it shares the same hard output bound as other untrusted file formats.
 */
export function boundedMath(code: string): string {
  const stream = 'return stringToUTF8String(fileStream.getString());';
  const word = 'return mathml ? stringToPDFString(mathml) : null;';
  const walk = 'function nodeToSerializable(node, parent, level = 0) {';
  const formula = 'if (obj.role === "Formula") {';
  const assign = 'obj.mathML = mathML;';
  const files = 'for (let af of AFs) {';
  if ([stream, word, walk, formula, assign, files].some((part) => code.split(part).length !== 2)) {
    throw new Error('Review PDF.js associated math files before upgrading the PDF worker.');
  }
  return code.replace(files, 'for (let af of AFs.slice(0, 8)) {')
    .replace(stream, `
      const flate = fileStream instanceof FlateStream;
      const raw = flate ? fileStream.stream : fileStream;
      if (!(raw instanceof Stream) || raw.length < 1 || raw.length > 32768) continue;
      raw.reset();
      return flate ? raw.getBytes().slice() : stringToUTF8String(raw.getString());`)
    .replace(word, 'return typeof mathml === "string" && mathml.length <= 32768 ? stringToPDFString(mathml) : null;')
    .replace(walk, 'let mathBudget = 524288, mathCount = 0;\n' + walk)
    .replace(formula, 'if (obj.role === "Formula" && mathBudget > 0 && mathCount++ < 256) {')
    .replace(assign, 'if ((mathBudget -= mathML.length) >= 0) ' + assign);
}

export function pdfText(): Plugin {
  return {
    name: 'liveprint:pdf-text',
    enforce: 'pre',
    transform(code, id) {
      const [path, query] = id.split('?');
      if (!path?.endsWith('/pdfjs-dist/build/pdf.worker.mjs') || query?.split('&').includes('url')) return;
      const notice = '/*! PDF.js, Copyright 2024 Mozilla Foundation. Apache-2.0. Modified by liveprint for marked Form streams, bounded MathML, inline ActualText, table and span attributes, stored form values and source stream ranges. See document-licenses.txt. */';
      const patched = [markedContentText, attachmentRange, storedAnswers, structureProperties, boundedMath, markedStreams]
        .reduce((source, modify) => modify(source), code);
      return { code: notice + '\n' + patched, map: null };
    },
  };
}
