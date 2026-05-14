// Converts Markdown text into Google Docs batchUpdate requests.
// Handles: H1/H2/H3, **bold**, *italic*, - bullets, 1. numbered, plain paragraphs.

function parseInline(text) {
  const segments = [];
  let remaining = text;
  while (remaining.length > 0) {
    const bi = remaining.match(/^\*\*\*([\s\S]*?)\*\*\*/);
    if (bi) { segments.push({ text: bi[1], bold: true, italic: true }); remaining = remaining.slice(bi[0].length); continue; }
    const b = remaining.match(/^\*\*([\s\S]*?)\*\*/);
    if (b)  { segments.push({ text: b[1],  bold: true, italic: false }); remaining = remaining.slice(b[0].length); continue; }
    const i = remaining.match(/^\*([\s\S]*?)\*/);
    if (i)  { segments.push({ text: i[1],  bold: false, italic: true }); remaining = remaining.slice(i[0].length); continue; }
    const next = remaining.search(/\*\*\*|\*\*|\*/);
    if (next === -1) { segments.push({ text: remaining, bold: false, italic: false }); break; }
    if (next > 0)    { segments.push({ text: remaining.slice(0, next), bold: false, italic: false }); }
    remaining = remaining.slice(next);
  }
  return segments.filter(s => s.text.length > 0);
}

export function markdownToDocsRequests(markdown, startIndex = 1) {
  const requests = [];
  let idx = startIndex;

  for (const line of markdown.split('\n')) {
    let namedStyle = null;
    let bulletPreset = null;
    let lineText = line;

    const h3 = line.match(/^### (.+)/);
    const h2 = line.match(/^## (.+)/);
    const h1 = line.match(/^# (.+)/);
    const ul = line.match(/^[\-\*] (.+)/);
    const ol = line.match(/^\d+\. (.+)/);

    if (h1)      { namedStyle = 'HEADING_1'; lineText = h1[1]; }
    else if (h2) { namedStyle = 'HEADING_2'; lineText = h2[1]; }
    else if (h3) { namedStyle = 'HEADING_3'; lineText = h3[1]; }
    else if (ul) { bulletPreset = 'BULLET_DISC_CIRCLE_SQUARE'; lineText = ul[1]; }
    else if (ol) { bulletPreset = 'NUMBERED_DECIMAL_ALPHA_ROMAN'; lineText = ol[1]; }

    const segments = parseInline(lineText);
    const fullText = segments.map(s => s.text).join('') + '\n';
    const lineEnd = idx + fullText.length;

    requests.push({ insertText: { location: { index: idx }, text: fullText } });

    if (namedStyle) {
      requests.push({
        updateParagraphStyle: {
          range: { startIndex: idx, endIndex: lineEnd },
          paragraphStyle: { namedStyleType: namedStyle },
          fields: 'namedStyleType',
        },
      });
    }

    if (bulletPreset) {
      requests.push({
        createParagraphBullets: {
          range: { startIndex: idx, endIndex: lineEnd - 1 },
          bulletPreset,
        },
      });
    }

    let segIdx = idx;
    for (const seg of segments) {
      if (seg.bold || seg.italic) {
        requests.push({
          updateTextStyle: {
            range: { startIndex: segIdx, endIndex: segIdx + seg.text.length },
            textStyle: { bold: !!seg.bold, italic: !!seg.italic },
            fields: [seg.bold && 'bold', seg.italic && 'italic'].filter(Boolean).join(','),
          },
        });
      }
      segIdx += seg.text.length;
    }

    idx = lineEnd;
  }

  return { requests, endIndex: idx };
}
