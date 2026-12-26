import { useEffect } from 'react';
import Router, { useRouter } from 'next/router';
import HyperDX from '@hyperdx/browser';

import api from '@/api';

const LOGIN_REDIRECT_KEY = 'hdx-login-redirect-url';

/** Goes to the page that was asked for before signing in. */
export function useLoginRedirect() {
  useEffect(() => {
    let redirectUrl: string | null = null;
    try {
      redirectUrl = window.sessionStorage.getItem(LOGIN_REDIRECT_KEY);
    } catch (error) {
      console.error(error);
    }
    if (redirectUrl) {
      window.sessionStorage.removeItem(LOGIN_REDIRECT_KEY);
      Router.push(redirectUrl);
    }
  }, []);
}

/** Tells the app's own telemetry which page is open and who uses it. */
export function useNavTelemetry(me: ReturnType<typeof api.useMe>['data']) {
  const { pathname, query } = useRouter();

  useEffect(() => {
    HyperDX.addAction('user navigated', {
      route: pathname,
      query: JSON.stringify(query),
    });
  }, [pathname, query]);

  useEffect(() => {
    if (me != null) {
      HyperDX.enableAdvancedNetworkCapture();
      HyperDX.setGlobalAttributes({
        userEmail: me.email,
        userName: me.name,
        teamName: me.team.name,
      });
    }
  }, [me]);
}
