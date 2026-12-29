import { describe, it, expect } from 'vitest';
import { parseFrontmatter, serializeFrontmatter, hasFrontmatter, hasDisplayableFrontmatter, tryParseFrontmatter } from './frontmatter';

describe('frontmatter', () => {
  describe('parseFrontmatter', () => {
    it('parses valid YAML frontmatter', () => {
      const content = `---\nname: pdf-processing\ndescription: Extract text from PDFs\n---\n# Body\n\nHello`;
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({ name: 'pdf-processing', description: 'Extract text from PDFs' });
      expect(result.body).toBe('# Body\n\nHello');
    });

    it('returns empty frontmatter when no frontmatter present', () => {
      const content = '# Just markdown\n\nNo frontmatter here.';
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe(content);
    });

    it('handles empty frontmatter block', () => {
      const content = '---\n\n---\nBody here';
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe('Body here');
    });

    it('handles frontmatter with extra fields', () => {
      const content = `---\nname: test\ntags:\n  - a\n  - b\n---\nBody`;
      const result = parseFrontmatter(content);
      expect(result.frontmatter.name).toBe('test');
      expect(result.frontmatter.tags).toEqual(['a', 'b']);
      expect(result.body).toBe('Body');
    });

    it('parses linked skill arrays', () => {
      const content = `---\nskills:\n  - missed-messages\n---\n# Missed Messages\n`;
      const result = parseFrontmatter(content);
      expect(result.frontmatter.skills).toEqual(['missed-messages']);
      expect(result.body).toBe('# Missed Messages\n');
    });

    it('handles invalid YAML gracefully', () => {
      const content = `---\n: broken: yaml: [unclosed\n---\nBody`;
      const result = parseFrontmatter(content);
      // Should treat as no frontmatter
      expect(result.body).toBe(content);
    });

    it('handles Windows line endings', () => {
      const content = '---\r\nname: test\r\n---\r\nBody';
      const result = parseFrontmatter(content);
      expect(result.frontmatter.name).toBe('test');
      expect(result.body).toBe('Body');
    });

    it('handles empty body', () => {
      const content = '---\nname: test\n---\n';
      const result = parseFrontmatter(content);
      expect(result.frontmatter.name).toBe('test');
      expect(result.body).toBe('');
    });
  });

  describe('serializeFrontmatter', () => {
    it('serializes frontmatter + body', () => {
      const result = serializeFrontmatter({ name: 'test', description: 'A test' }, '# Body\n');
      expect(result).toMatch(/^---\n/);
      expect(result).toContain('name: test');
      expect(result).toContain('description: A test');
      expect(result).toMatch(/---\n# Body\n$/);
    });

    it('returns just body when frontmatter is empty', () => {
      const result = serializeFrontmatter({}, '# Body\n');
      expect(result).toBe('# Body\n');
    });

    it('skips undefined/null values', () => {
      const result = serializeFrontmatter({ name: 'test', extra: undefined, other: null } as any, 'Body');
      expect(result).toContain('name: test');
      expect(result).not.toContain('extra');
      expect(result).not.toContain('other');
    });

    it('roundtrips through parse', () => {
      const original = { name: 'pdf-processing', description: 'Extract text from PDFs' };
      const body = '# PDF Processing\n\nHandles PDF files.\n';
      const serialized = serializeFrontmatter(original, body);
      const parsed = parseFrontmatter(serialized);
      expect(parsed.frontmatter.name).toBe('pdf-processing');
      expect(parsed.frontmatter.description).toBe('Extract text from PDFs');
      expect(parsed.body).toBe(body);
    });

    it('roundtrips array fields', () => {
      const serialized = serializeFrontmatter({ skills: ['missed-messages'] }, '# Missed Messages\n');
      const parsed = parseFrontmatter(serialized);
      expect(parsed.frontmatter.skills).toEqual(['missed-messages']);
      expect(parsed.body).toBe('# Missed Messages\n');
    });
  });

  describe('tryParseFrontmatter', () => {
    it.each([
      ['a rule above text', '---\nIntroduction\n---\nBody'],
      ['a rule above a list', '---\n- one\n- two\n---\nBody'],
      ['a rule above text with a colon', '---\nNote: see: below\n\n---\nBody'.replace('Note: see', 'Please note: see')],
      ['a longer closing line', '---\ntitle: x\n----\nBody'],
    ])('leaves a document that opens with %s alone', (_case, content) => {
      expect(tryParseFrontmatter(content)).toEqual({ frontmatter: {}, body: content });
    });

    it('writes back dates and versions as they were written', () => {
      const { frontmatter, body } = parseFrontmatter('---\ndue: 2026-01-05\n---\nBody');
      expect(serializeFrontmatter(frontmatter, body)).toBe('---\ndue: 2026-01-05\n---\nBody');
    });

    it('returns null for invalid YAML frontmatter', () => {
      expect(tryParseFrontmatter('---\ntitle: [unclosed\n---\nBody')).toBeNull();
    });
  });

  describe('hasFrontmatter', () => {
    it('returns true for content with frontmatter', () => {
      expect(hasFrontmatter('---\nname: test\n---\nBody')).toBe(true);
    });

    it('returns false for content without frontmatter', () => {
      expect(hasFrontmatter('# Just markdown')).toBe(false);
    });

    it('returns false for content with only one delimiter', () => {
      expect(hasFrontmatter('---\nNot real frontmatter')).toBe(false);
    });
  });

  describe('hasDisplayableFrontmatter', () => {
    it('returns false for empty frontmatter', () => {
      expect(hasDisplayableFrontmatter({})).toBe(false);
    });

    it('returns false when only managed skills key is present', () => {
      expect(hasDisplayableFrontmatter({ skills: ['missed-messages'] })).toBe(false);
    });

    it('returns true when a name is set', () => {
      expect(hasDisplayableFrontmatter({ name: 'pdf-processing' })).toBe(true);
    });

    it('returns false when name and description are empty or whitespace', () => {
      expect(hasDisplayableFrontmatter({ name: '', description: '   ' })).toBe(false);
    });

    it('ignores an empty description', () => {
      expect(hasDisplayableFrontmatter({ description: '' })).toBe(false);
    });

    it('returns true for non-managed extra keys with values', () => {
      expect(hasDisplayableFrontmatter({ tags: ['a', 'b'] })).toBe(true);
    });

    it('returns false for an empty extra array', () => {
      expect(hasDisplayableFrontmatter({ tags: [] })).toBe(false);
    });

    it('ignores null and undefined values', () => {
      expect(hasDisplayableFrontmatter({ name: null, description: undefined })).toBe(false);
    });

    it('treats numbers and booleans as displayable', () => {
      expect(hasDisplayableFrontmatter({ version: 0 })).toBe(true);
      expect(hasDisplayableFrontmatter({ enabled: false })).toBe(true);
    });

    it('shows the editor for a skill alongside managed skills', () => {
      expect(hasDisplayableFrontmatter({ name: 'demo', description: '', skills: ['x'] })).toBe(true);
    });
  });
});
