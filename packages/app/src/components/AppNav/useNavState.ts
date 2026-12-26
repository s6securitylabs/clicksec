import { useHotkeys, useLocalStorage } from '@mantine/hooks';

import { useWindowSize } from '@/utils';

/** Below this width the menu is a drawer. Keep in step with AppNav.module.scss. */
const PHONE_WIDTH = 700;
/** Below this width the menu starts as a narrow strip. */
const SMALL_WIDTH = 900;

/** Whether the menu is open, a strip or a drawer. The choice is remembered. */
export function useNavState() {
  const { width = 1000 } = useWindowSize();
  const [isPreferCollapsed, setIsPreferCollapsed] = useLocalStorage<boolean>({
    key: 'isNavCollapsed',
    defaultValue: false,
  });
  // A small window has its own choice, because the menu takes a larger part
  // of it. Without a choice it gets the strip.
  const [isOpenWhenSmall, setIsOpenWhenSmall] = useLocalStorage<boolean>({
    key: 'isNavOpenOnSmallWindow',
    defaultValue: false,
  });

  const isPhone = width <= PHONE_WIDTH;
  const isSmall = width < SMALL_WIDTH;
  const isCollapsed =
    !isPhone && (isSmall ? !isOpenWhenSmall : isPreferCollapsed);

  const toggle = () => {
    if (isPhone) return;
    if (isSmall) setIsOpenWhenSmall(open => !open);
    else setIsPreferCollapsed(collapsed => !collapsed);
  };
  useHotkeys([['mod+B', toggle]]);

  return { isPhone, isCollapsed, toggle };
}
