import { useState } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AddressSearchField } from '@/components/ListTable';

import '@/setupTests';

const onSearch = jest.fn();

/** Its last button stands in for an address that hands back other text. */
function List({ handedBack }: { handedBack: string }) {
  const [search, setSearch] = useState<string | null>(null);
  return (
    <>
      <AddressSearchField
        label="Search investigations"
        value={search}
        onChange={value => {
          onSearch(value);
          setSearch(value);
        }}
      />
      <button type="button">Elsewhere</button>
      <button type="button" onClick={() => setSearch(handedBack)}>
        Hand back
      </button>
    </>
  );
}

const field = () =>
  screen.getByRole('textbox', { name: 'Search investigations' });

/** Clicks without moving the focus: the address does that by itself. */
const handBack = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Hand back' }));

beforeEach(() => {
  onSearch.mockClear();
  renderWithMantine(<List handedBack="f" />);
});

it('keeps letters that were typed while the address was behind', async () => {
  await userEvent.type(field(), 'fai');
  handBack();
  await userEvent.type(field(), 'led');

  expect(field()).toHaveValue('failed');
  expect(onSearch).toHaveBeenLastCalledWith('failed');
});

it('follows the address again once the person has left the field', async () => {
  await userEvent.type(field(), 'failed');
  await userEvent.click(screen.getByRole('button', { name: 'Elsewhere' }));
  handBack();

  expect(field()).toHaveValue('f');
});

it('takes the search out of the address when the field is emptied', async () => {
  await userEvent.type(field(), 'a');
  await userEvent.clear(field());

  expect(onSearch).toHaveBeenLastCalledWith(null);
});

it('goes to the field with the / key', async () => {
  await userEvent.keyboard('/');

  expect(field()).toHaveFocus();
  expect(field()).toHaveValue('');
});
