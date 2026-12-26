import ReactMarkdown from 'react-markdown';
import { Collapse, UnstyledButton } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

import styles from './AlertRow.module.scss';

export function AlertNote({ note }: { note: string }) {
  const [opened, { toggle }] = useDisclosure(false);
  const Chevron = opened ? IconChevronDown : IconChevronRight;

  return (
    <div className={styles.note}>
      <UnstyledButton
        data-testid="alert-note-section"
        className={styles.noteToggle}
        aria-expanded={opened}
        onClick={toggle}
      >
        <Chevron size={12} /> Note
      </UnstyledButton>
      <Collapse expanded={opened}>
        <div className="hdx-markdown fs-8" data-testid="alert-note-content">
          {opened && (
            <ReactMarkdown
              components={{
                a: props => (
                  <a
                    {...props}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                  />
                ),
                img: props => (
                  <img {...props} referrerPolicy="no-referrer" loading="lazy" />
                ),
              }}
            >
              {note}
            </ReactMarkdown>
          )}
        </div>
      </Collapse>
    </div>
  );
}
