import React from 'react';

export const AppNavContext = React.createContext<{
  isCollapsed: boolean;
  pathname: string;
}>({
  isCollapsed: false,
  pathname: '/',
});
