import { describe, it, expect } from 'vitest';
import { decodeHtmlEntities } from '../src/bot/socialEmbedFix.js';
import { stripHtmlTags } from '../src/utils/stripHtmlTags.js';

describe('CodeQL security fixes', () => {
  describe('decodeHtmlEntities (single-pass, no double-unescaping)', () => {
    it('decodes standard named, decimal, and hex entities', () => {
      expect(decodeHtmlEntities('&lt;tag&gt; &quot;hi&quot; &apos;ok&apos; &#039;a&#039; &#39;b&#39; &nbsp; &#65; &#x41;'))
        .toBe('<tag> "hi" \'ok\' \'a\' \'b\'   A A');
    });

    it('does not double-unescape nested amp entities', () => {
      expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
      expect(decodeHtmlEntities('&amp;#39;')).toBe('&#39;');
      expect(decodeHtmlEntities('&amp;amp;')).toBe('&amp;');
    });

    it('preserves unknown entities and handles empty input', () => {
      expect(decodeHtmlEntities('&unknown;')).toBe('&unknown;');
      expect(decodeHtmlEntities('')).toBe('');
      expect(decodeHtmlEntities(null)).toBe('');
    });
  });

  describe('stripHtmlTags (fixed-point removal)', () => {
    it('removes standard and nested HTML tags completely', () => {
      expect(stripHtmlTags('<mainText>Deals <magicDamage>50</magicDamage> damage</mainText>'))
        .toBe('Deals 50 damage');
      const nested = stripHtmlTags('<<script>script>alert(1)<</script>/script>');
      expect(nested).not.toContain('<script>');
      expect(nested).not.toContain('</script>');
    });

    it('preserves standalone angle brackets and handles nullish input', () => {
      expect(stripHtmlTags('Deals > 50% damage')).toBe('Deals > 50% damage');
      expect(stripHtmlTags('x < 10')).toBe('x < 10');
      expect(stripHtmlTags(null)).toBe('');
      expect(stripHtmlTags(undefined)).toBe('');
    });
  });
});
