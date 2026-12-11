import { describe, expect, it } from 'vitest';
import { parseBlocks } from '../md/blocks';
import { formatImageAlt, imageLineOpts, parseImageAlt, setImageOpts } from '../md/image';
import { htmlToMarkdown } from '../md/html';
import { inlineToHtml, markdownToHtml } from '../md/toHtml';

describe('image options in the alt text', () => {
  it('without options: left, natural width', () => {
    expect(parseImageAlt('Photo')).toEqual({ alt: 'Photo', align: 'left', width: 0 });
    expect(parseImageAlt('')).toEqual({ alt: '', align: 'left', width: 0 });
  });

  it('alignment and width (any order, at the end)', () => {
    expect(parseImageAlt('Photo|center')).toEqual({ alt: 'Photo', align: 'center', width: 0 });
    expect(parseImageAlt('Photo|right|400')).toEqual({ alt: 'Photo', align: 'right', width: 400 });
    expect(parseImageAlt('Photo|400|center')).toEqual({ alt: 'Photo', align: 'center', width: 400 });
    expect(parseImageAlt('Photo|300x200')).toEqual({ alt: 'Photo', align: 'left', width: 300 });
    expect(parseImageAlt('Photo|CENTER')).toEqual({ alt: 'Photo', align: 'center', width: 0 });
  });

  it('pipes that are no options stay in the alt text', () => {
    expect(parseImageAlt('a|b')).toEqual({ alt: 'a|b', align: 'left', width: 0 });
    expect(parseImageAlt('a|b|center')).toEqual({ alt: 'a|b', align: 'center', width: 0 });
    // the first part is always the alt text
    expect(parseImageAlt('center')).toEqual({ alt: 'center', align: 'left', width: 0 });
    expect(parseImageAlt('400')).toEqual({ alt: '400', align: 'left', width: 0 });
  });

  it('formats canonically (left = no option)', () => {
    expect(formatImageAlt({ alt: 'x', align: 'left', width: 0 })).toBe('x');
    expect(formatImageAlt({ alt: 'x', align: 'center', width: 0 })).toBe('x|center');
    expect(formatImageAlt({ alt: 'x', align: 'right', width: 400 })).toBe('x|right|400');
    expect(formatImageAlt({ alt: 'x', align: 'left', width: 250 })).toBe('x|250');
  });

  it('setImageOpts changes only the alt text of the line', () => {
    expect(setImageOpts('![Photo](/a.png)', { align: 'center' })).toBe('![Photo|center](/a.png)');
    expect(setImageOpts('![Photo|center|400](/a.png "t")', { align: 'right' })).toBe('![Photo|right|400](/a.png "t")');
    expect(setImageOpts('![Photo|right|400](/a.png)', { align: 'left' })).toBe('![Photo|400](/a.png)');
    expect(setImageOpts('  ![|center](/a.png)', { align: 'left' })).toBe('  ![](/a.png)');
    expect(setImageOpts('![a](/a.png)', { width: 320 })).toBe('![a|320](/a.png)');
    expect(setImageOpts('no image', { align: 'center' })).toBe('no image');
    expect(imageLineOpts('![x|center](/a.png)')?.align).toBe('center');
    expect(imageLineOpts('text')).toBeNull();
  });

  it('the line stays an image block with the URL as info', () => {
    const b = parseBlocks(['![Photo|center|400](/f/a.png)'])[0];
    expect(b.type).toBe('image');
    expect(b.info).toBe('/f/a.png');
  });
});

describe('image options in HTML', () => {
  it('Markdown → HTML: alignment + width, clean alt text', () => {
    expect(markdownToHtml('![Photo|center|400](/a.png)')).toBe(
      '<p style="text-align:center"><img src="/a.png" alt="Photo" data-align="center" width="400" data-width="400"></p>',
    );
    expect(markdownToHtml('![Photo](/a.png)')).toBe('<p><img src="/a.png" alt="Photo"></p>');
    expect(inlineToHtml('x ![a|right](/a.png)')).toBe('x <img src="/a.png" alt="a">');
  });

  it('round trip HTML → Markdown keeps alignment and width', () => {
    expect(htmlToMarkdown(markdownToHtml('![Photo|right|320](/a.png)')).trim()).toBe('![Photo|right|320](/a.png)');
    expect(htmlToMarkdown(markdownToHtml('![Photo|center](/a.png)')).trim()).toBe('![Photo|center](/a.png)');
  });

  it('foreign HTML: width attribute and pipes in the alt text are not taken as options', () => {
    expect(htmlToMarkdown('<p><img src="/a.png" alt="a|center" width="600"></p>').trim()).toBe('![acenter](/a.png)');
  });
});
