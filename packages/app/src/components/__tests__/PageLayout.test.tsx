import React from 'react';
import { render, screen } from '@testing-library/react';

import { PageLayout } from '@/components/PageLayout';

it('guards both header and body interactions only while the page is inert', () => {
  const props = {
    'data-testid': 'page',
    header: <button>Header edit</button>,
    content: <button>Body edit</button>,
  };
  const { rerender } = render(<PageLayout {...props} inert />);
  const root = screen.getByTestId('page');
  expect(root).toHaveAttribute('inert');
  expect(
    screen.getByRole('button', { name: 'Header edit' }).closest('[inert]'),
  ).toBe(root);
  expect(
    screen.getByRole('button', { name: 'Body edit' }).closest('[inert]'),
  ).toBe(root);
  rerender(<PageLayout {...props} />);
  expect(root).not.toHaveAttribute('inert');
});
