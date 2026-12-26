import cx from 'classnames';
import { Text, TextProps } from '@mantine/core';

import { getLogLevelClass } from '@/utils';

import styles from './LogLevel.module.scss';

export default function LogLevel({
  level,
  className,
  ...props
}: { level: string } & TextProps) {
  const levelClass = getLogLevelClass(level);

  return (
    <Text
      component="span"
      size="xs"
      className={cx(
        styles.level,
        levelClass === 'error'
          ? styles.error
          : levelClass === 'warn'
            ? styles.warn
            : styles.other,
        className,
      )}
      {...props}
    >
      {level}
    </Text>
  );
}
