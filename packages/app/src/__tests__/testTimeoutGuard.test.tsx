// Times tests out on purpose to show that they cannot reach the next test.
// `it.failing` passes only when its test fails, and here it fails by timeout.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('a test that times out while it is typing', () => {
  let oldInput: HTMLInputElement;
  const text = 'x'.repeat(100_000);

  it.failing(
    'is still typing when its limit passes',
    async () => {
      render(<input aria-label="Old page" />);
      oldInput = screen.getByLabelText('Old page');
      await userEvent.type(oldInput, text);
    },
    1000,
  );

  it('types nothing into the page of the next test', async () => {
    // It really was interrupted halfway.
    const typed = oldInput.value.length;
    expect(typed).toBeGreaterThan(0);
    expect(typed).toBeLessThan(text.length);

    render(<input aria-label="New page" />);
    const input = screen.getByLabelText('New page');
    input.focus();
    await pause(300);
    expect(input).toHaveValue('');
    expect(oldInput.value).toHaveLength(typed);

    await userEvent.type(input, 'clean');
    expect(input).toHaveValue('clean');
  });
});

describe('a test that times out and then tries to carry on', () => {
  it.failing(
    'reaches its next step only after its limit',
    async () => {
      await pause(500);
      render(<p>Left over from the old test</p>);
    },
    100,
  );

  it('draws nothing on the page of the next test', async () => {
    await pause(700);
    expect(screen.queryByText(/Left over/)).not.toBeInTheDocument();
  });
});
