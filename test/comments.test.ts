import { unzipSync, zipSync } from 'fflate';
import { expect, test } from 'vitest';
import { commentedWord } from '../bench/document-fixtures.mjs';
import { Comments } from '../src/interop/comments';
import { Conversion } from '../src/interop/convert';
import { decode, encode } from '../src/interop/limits';
import { markdown, paragraph } from '../src/interop/rich';
import { readWord } from '../src/interop/word/read';
import { Archive } from '../src/interop/zip';

test('Word comments target actual visible runs including identical styled words, never the whole comments part', async () => {
  const { text, comments } = await readWord(new Archive(commentedWord()));
  expect(text).toContain('Contact Support by Friday.');
  expect(text).not.toMatch(/Retired|Private|Check|cost|month to May|Unpublished|[\ue000\ue001]/);
  expect(comments).toEqual([
    { offset: text.indexOf('April'), message: 'Is April confirmed?' },
    { offset: text.lastIndexOf('April'), message: 'Change the second month to May.' },
    { offset: text.indexOf('20.00'), message: 'Confirm <em>cost</em>.' },
    { message: 'Check the date.' },
  ]);
});

test.each(['missing', 'external', 'invalid', 'duplicate'])('a %s comments part cannot damage the body or invent a link', async (problem) => {
  const parts = unzipSync(commentedWord());
  const file = 'word/feedback.xml', rels = 'word/_rels/document.xml.rels';
  if (problem === 'missing') delete parts[file];
  if (problem === 'invalid') parts[file] = encode('<oops>');
  if (problem === 'external') parts[rels] = encode(decode(parts[rels]!).replace('Target="feedback.xml"', 'Target="https://invalid.example/" TargetMode="External"'));
  if (problem === 'duplicate') parts[file] = encode(decode(parts[file]!).replace('w:id="4"', 'w:id="1"'));
  const { comments, text } = await readWord(new Archive(zipSync(parts)));
  expect(text).toContain('Contact Support by Friday.');
  expect(JSON.stringify(comments ?? [])).not.toMatch(/Unpublished|April confirmed/);
  if (problem === 'duplicate') expect(comments).toHaveLength(3);
  else expect(comments).toBeUndefined();
});

test('overlapping ranges keep code units for escaped text in nested lists, even after trimming', () => {
  const ctx = new Conversion(), comments = new Comments();
  const first = { text: '  🚚 & ' }, second = { text: 'a_*b', italic: true };
  for (const id of ['a', 'b', 'c']) {
    comments.start(id);
    comments.reference(id);
    comments.message(id, id);
    if (id === 'b') comments.track(first);
  }
  comments.track(second);
  ctx.doc.blocks = [{ kind: 'quote', blocks: [{ kind: 'list', entries: [{ blocks: [paragraph([first, second])] }] }] }];
  const { text, comments: result } = comments.finish(ctx.doc, ctx.finish());
  expect(text).toBe('> - 🚚 & *a\\_\\*b*\n');
  expect(result?.map((link) => link.offset)).toEqual([text.indexOf('🚚'), text.indexOf('🚚'), text.indexOf('a\\')]);
  expect(markdown(ctx.doc)).toBe(text);
});

test('reserved characters stay literal and an ambiguous offset never changes the rendered text', () => {
  const ctx = new Conversion(), comments = new Comments(), input = { text: '\ue0000\ue001line' };
  comments.start('a');
  comments.track(input);
  comments.reference('a');
  comments.message('a', 'Check this');
  ctx.doc.blocks = [paragraph([input])];
  const result = comments.finish(ctx.doc, ctx.finish());
  expect(result.text).toBe(input.text + '\n');
  expect(result.comments).toEqual([{ message: 'Check this' }]);
});
