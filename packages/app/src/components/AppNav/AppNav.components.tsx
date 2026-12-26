import React from 'react';
import Link from 'next/link';
import cx from 'classnames';
import {
  Avatar,
  Group,
  Menu,
  Text,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconBook,
  IconBulb,
  IconChevronRight,
  IconCode,
  IconHelp,
  IconKey,
  IconKeyboard,
  IconLogout,
  IconMessage,
  IconSettings,
  IconSparkles,
  IconUserCog,
} from '@tabler/icons-react';

import { IS_LOCAL_MODE } from '@/config';
import { getSourceOffer } from '@/sourceOffer';

import { AppNavContext } from './AppNavContext';
import { AppNavFeedbackModal, useFeedbackEnabled } from './AppNavFeedback';
import { NavTooltip } from './AppNavLink';
import { ChangelogModal } from './ChangelogModal';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';

import styles from './AppNav.module.scss';

type AppNavUserMenuProps = {
  userName?: string;
  teamName?: string;
  logoutUrl?: string | null;
  onClickUserPreferences?: () => void;
};

const getUserInitials = (userName: string) => {
  const nameParts = userName.trim().split(/\s+/).filter(Boolean);

  if (nameParts.length === 0) {
    return 'U';
  }

  return nameParts.map(name => name.charAt(0).toUpperCase()).join('');
};

export const AppNavUserMenu = ({
  userName = 'User',
  teamName,
  logoutUrl,
  onClickUserPreferences,
}: AppNavUserMenuProps) => {
  const { isCollapsed } = React.use(AppNavContext);
  const resolvedUserName = userName.trim() || 'User';

  const initials = getUserInitials(resolvedUserName);

  const displayName = IS_LOCAL_MODE ? 'Local mode' : resolvedUserName;

  return (
    <Menu position="top-start" transitionProps={{ transition: 'fade-up' }}>
      <NavTooltip label={displayName}>
        <div>
          <Menu.Target>
            <UnstyledButton
              type="button"
              aria-label="Open user menu"
              data-testid="user-menu-trigger"
              className={cx(styles.userMenu, {
                [styles.userMenuCollapsed]: isCollapsed,
              })}
            >
              <Group gap="xs" wrap="nowrap" miw={0}>
                <Avatar size="sm" radius="xl" color="gray">
                  {initials}
                </Avatar>
                {!isCollapsed && (
                  <>
                    <Tooltip
                      fz="xs"
                      color="gray"
                      ta="center"
                      label={
                        <>
                          <strong>{displayName}</strong>
                          <br />
                          {teamName}
                        </>
                      }
                      openDelay={250}
                    >
                      <div className={styles.userMenuInfo}>
                        <Text
                          size="xs"
                          fw="bold"
                          lh={1.1}
                          className={styles.userMenuName}
                        >
                          {displayName}
                        </Text>
                        <Text size="xs" className={styles.userMenuTeam}>
                          {teamName}
                        </Text>
                      </div>
                    </Tooltip>
                    <IconChevronRight size={14} />
                  </>
                )}
              </Group>
            </UnstyledButton>
          </Menu.Target>
        </div>
      </NavTooltip>
      <Menu.Dropdown>
        {IS_LOCAL_MODE ? (
          <Menu.Label fz="xs">Local mode</Menu.Label>
        ) : (
          <Menu.Item
            data-testid="team-settings-menu-item"
            href="/team"
            component={Link}
            leftSection={<IconSettings size={16} />}
          >
            Team settings
          </Menu.Item>
        )}
        <Menu.Item
          data-testid="user-preferences-menu-item"
          leftSection={<IconUserCog size={16} />}
          onClick={onClickUserPreferences}
        >
          User preferences
        </Menu.Item>
        {!IS_LOCAL_MODE && (
          <Menu.Item
            data-testid="my-account-menu-item"
            href="/team?tab=account"
            component={Link}
            leftSection={<IconKey size={16} />}
          >
            Password and access key
          </Menu.Item>
        )}
        {logoutUrl && (
          <>
            <Menu.Divider />
            <Menu.Item
              data-testid="logout-menu-item"
              color="red"
              leftSection={<IconLogout size={16} />}
              component={Link}
              href={logoutUrl}
            >
              Log out
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
};

export const AppNavHelpMenu = ({ version }: { version?: string }) => {
  const { isCollapsed } = React.use(AppNavContext);
  const [
    shortcutsOpened,
    { open: openShortcutsModal, close: closeShortcutsModal },
  ] = useDisclosure(false);
  const [
    changelogOpened,
    { open: openChangelogModal, close: closeChangelogModal },
  ] = useDisclosure(false);
  const [
    feedbackOpened,
    { open: openFeedbackModal, close: closeFeedbackModal },
  ] = useDisclosure(false);
  const isFeedbackEnabled = useFeedbackEnabled();
  const source = getSourceOffer();

  return (
    <>
      <Menu
        position="right-start"
        transitionProps={{ transition: 'fade-right' }}
      >
        <NavTooltip label="Help">
          <div>
            <Menu.Target>
              <UnstyledButton
                data-testid="help-menu-trigger"
                aria-label="Help"
                className={styles.navItem}
              >
                <span className={styles.navItemIcon}>
                  <IconHelp size={16} />
                </span>
                {!isCollapsed && (
                  <span className={styles.navItemLabel}>Help</span>
                )}
              </UnstyledButton>
            </Menu.Target>
          </div>
        </NavTooltip>
        <Menu.Dropdown>
          <Menu.Label>
            Help{' '}
            {version && (
              <Text size="xs" component="span">
                v{version}
              </Text>
            )}
          </Menu.Label>

          {source.docs && (
            <>
              <Menu.Item
                data-testid="documentation-menu-item"
                href={source.docs.overview}
                component="a"
                target="_blank"
                rel="noopener noreferrer"
                leftSection={<IconBook size={16} />}
              >
                Documentation
              </Menu.Item>
              <Menu.Item
                data-testid="setup-instructions-menu-item"
                leftSection={<IconBulb size={16} />}
                href={source.docs.setup}
                component="a"
                target="_blank"
                rel="noopener noreferrer"
              >
                Setup Instructions
              </Menu.Item>
            </>
          )}
          <Menu.Item
            data-testid="changelog-menu-item"
            leftSection={<IconSparkles size={16} />}
            onClick={openChangelogModal}
          >
            What&apos;s new
          </Menu.Item>
          <Menu.Item
            data-testid="keyboard-shortcuts-menu-item"
            leftSection={<IconKeyboard size={16} />}
            onClick={openShortcutsModal}
          >
            Keyboard shortcuts
          </Menu.Item>
          {isFeedbackEnabled && (
            <Menu.Item
              data-testid="feedback-menu-item"
              leftSection={<IconMessage size={16} />}
              onClick={openFeedbackModal}
            >
              Give feedback
            </Menu.Item>
          )}
          {source.href && (
            <Menu.Item
              data-testid="source-code-menu-item"
              leftSection={<IconCode size={16} />}
              component="a"
              href={source.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              Source code (AGPL-3.0)
              {source.version && (
                <Text size="xs" c="dimmed">
                  Version {source.version}
                </Text>
              )}
            </Menu.Item>
          )}
        </Menu.Dropdown>
      </Menu>
      <KeyboardShortcutsModal
        opened={shortcutsOpened}
        onClose={closeShortcutsModal}
      />
      <ChangelogModal opened={changelogOpened} onClose={closeChangelogModal} />
      {isFeedbackEnabled && (
        <AppNavFeedbackModal
          opened={feedbackOpened}
          onClose={closeFeedbackModal}
        />
      )}
    </>
  );
};
