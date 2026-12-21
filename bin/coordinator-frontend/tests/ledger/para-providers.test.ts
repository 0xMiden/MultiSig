import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const requireFromRoot = createRequire(resolve(ROOT, 'package.json'));

describe('Para 3.32 provider and lockfile contract', () => {
  it('imports @getpara/react-sdk-lite/styles.css with modal utility classes', () => {
    const providers = readFileSync(resolve(ROOT, 'src/components/Providers.tsx'), 'utf8');
    expect(providers).toContain("import '@getpara/react-sdk-lite/styles.css'");
    const cssPath = requireFromRoot.resolve('@getpara/react-sdk-lite/styles.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.para\\:fixed');
    expect(css).toContain('--para-color-background');
  });

  it('never blocks the app on waitForReady and disables the duplicate embedded modal', () => {
    const providers = readFileSync(resolve(ROOT, 'src/components/Providers.tsx'), 'utf8');
    expect(providers).toMatch(/waitForReady=\{false\}/);
    expect(providers).toContain('disableEmbeddedModal: true');
    expect(providers).not.toMatch(/import\(['"]@getpara\/react-sdk-lite['"]\)/);
  });

  it('keeps @opentelemetry/api below 1.10.0 to satisfy OpenTelemetry peer ranges', () => {
    const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; peerDependencies?: Record<string, string> }>;
    };
    const api = lock.packages['node_modules/@opentelemetry/api'];
    expect(api?.version).toBeDefined();
    const [major, minor] = (api!.version!).split('.').map(Number);
    expect(major === 1 && minor >= 9 && minor < 10).toBe(true);
    expect(lock.packages['node_modules/@farcaster/miniapp-sdk']).toBeUndefined();
  });
});
