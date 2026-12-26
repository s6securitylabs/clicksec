import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('ClickSec recovery refuses unsafe restores before overwriting data', () => {
  execFileSync(
    'python3',
    ['-m', 'unittest', 'discover', '-s', 'scripts/deploy/__tests__', '-v'],
    { stdio: 'pipe' },
  );
});
