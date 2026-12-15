import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmailBody } from '@/components/inbox/EmailBody';

describe('Email body link display', () => {
  it('keeps the original URL target while hiding long query strings from display', () => {
    const longParameter = `tracking=${'x'.repeat(120)}`;
    const originalUrl = `https://example.com/document/view?${longParameter}&source=email`;
    const markup = renderToStaticMarkup(
      createElement(EmailBody, { text: `Review this link: ${originalUrl}`, html: null }),
    );

    expect(markup).toContain(`href="${originalUrl.replace(/&/g, '&amp;')}"`);
    expect(markup).toContain('https://example.com/document/view?…');
    expect(/<a\b[^>]*>https:\/\/example\.com\/document\/view\?…<\/a>/.test(markup)).toBe(true);
    expect(markup).toContain('rel="noopener noreferrer"');
  });

  it('preserves ordinary URLs and punctuation without linking non-web schemes', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailBody, { text: 'See https://example.com/path. Not javascript:alert(1)', html: null }),
    );

    expect(markup).toContain('href="https://example.com/path"');
    expect(markup).toContain('</a>. Not javascript:alert(1)');
    expect(markup).not.toContain('href="javascript:');
  });
});
