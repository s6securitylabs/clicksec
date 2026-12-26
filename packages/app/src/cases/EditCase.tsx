import { Button, Modal } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { IconPencil } from '@tabler/icons-react';

import type { CaseSummary } from '@/cases/api';
import { CaseEditor } from '@/cases/CaseEditor';

export function EditCase({ caseDoc }: { caseDoc: CaseSummary }) {
  const [opened, { open, close }] = useDisclosure(false);
  return (
    <>
      <Button
        variant="secondary"
        leftSection={<IconPencil size={16} />}
        onClick={open}
      >
        Edit
      </Button>
      <Modal
        title="Edit investigation"
        size="lg"
        opened={opened}
        onClose={close}
        // A click beside the window should not throw away what was written.
        closeOnClickOutside={false}
      >
        <CaseEditor
          caseDoc={caseDoc}
          onCancel={close}
          onSaved={() => {
            close();
            notifications.show({
              color: 'green',
              message: 'Investigation saved',
            });
          }}
        />
      </Modal>
    </>
  );
}
