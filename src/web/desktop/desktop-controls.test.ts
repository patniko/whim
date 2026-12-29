import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { WEB_ACCESS } from '../../shared/web-access';
import { DESKTOP_CONTROLS, desktopControlStyles } from './desktop-controls';

const RENDERER = path.join(__dirname, '..', '..', 'renderer');
const sources = fs.readdirSync(RENDERER, { recursive: true, encoding: 'utf-8' })
  .filter((file) => /\.(html|tsx?)$/.test(file) && !file.includes('.test.'))
  .map((file) => fs.readFileSync(path.join(RENDERER, file), 'utf-8')).join('\n');

describe('controls that only work in the desktop app', () => {
  // A renamed control would otherwise come back in browsers, where it does nothing.
  it.each([...desktopControlStyles().matchAll(/[#.]([a-z][\w-]+)|\[title="([^"]+)"\]/g)].map((match) => match[1] ?? match[2]))(
    'still has "%s" in the interface', (name) => {
      expect(sources).toMatch(new RegExp(`["'\\s]${name}["'\\s]`));
    },
  );

  it('shows a control again once browsers may use it', () => {
    const [selector, channel] = DESKTOP_CONTROLS.find(([, name]) => name in WEB_ACCESS)!;
    expect(desktopControlStyles()).toContain(selector);
    const access = WEB_ACCESS as Record<string, string>;
    const before = access[channel];
    access[channel] = 'allow';
    expect(desktopControlStyles()).not.toContain(selector);
    access[channel] = before;
  });
});
