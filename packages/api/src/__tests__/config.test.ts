describe('config', () => {
  const loadConfig = () =>
    jest.requireActual<typeof import('@/config')>('@/config');
  describe('limit on requests', () => {
    const name = 'CLICKSEC_API_MAX_REQUESTS';
    const original = process.env[name];
    afterEach(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
      jest.restoreAllMocks();
      jest.resetModules();
    });
    it('uses a whole number above 0', () => {
      process.env[name] = '25';
      jest.resetModules();
      const { MAX_REQUESTS, MAX_UNKNOWN_REQUESTS, MAX_CONNECTIONS } =
        loadConfig();
      expect(MAX_REQUESTS).toBe(25);
      // The share for unknown callers stays below the total.
      expect(MAX_UNKNOWN_REQUESTS).toBe(5);
      expect(MAX_CONNECTIONS).toBe(2000);
    });
    it.each(['0', '-5', 'many', '1.5', '1e3', '99999999999'])(
      'keeps the default and says so when it is %s',
      value => {
        const warn = jest.spyOn(console, 'warn').mockImplementation();
        process.env[name] = value;
        jest.resetModules();
        expect(loadConfig().MAX_REQUESTS).toBe(1000);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(name));
      },
    );
  });
  describe('address of MongoDB', () => {
    const original = process.env.MONGO_URI;
    afterEach(() => {
      if (original === undefined) delete process.env.MONGO_URI;
      else process.env.MONGO_URI = original;
      jest.resetModules();
    });
    it.each(['mongodb+srv://db.example.com/x', ' MongoDB+SRV://a.b.c/x'])(
      'refuses the form that trusts DNS: %s',
      uri => {
        process.env.MONGO_URI = uri;
        jest.resetModules();
        expect(loadConfig).toThrow('MONGO_URI starts with mongodb+srv://');
      },
    );
    it('accepts the ordinary form', () => {
      process.env.MONGO_URI = 'mongodb://db:27017/hyperdx';
      jest.resetModules();
      expect(loadConfig().MONGO_URI).toBe('mongodb://db:27017/hyperdx');
    });
  });
  describe('old password hashes', () => {
    const name = 'CLICKSEC_KEEP_OLD_PASSWORD_HASHES';
    const original = process.env[name];
    afterEach(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
      jest.resetModules();
    });
    it.each([
      [undefined, false],
      ['', false],
      ['false', false],
      ['true', true],
      [' True ', true],
    ])('with %j are kept: %s', (value, kept) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      jest.resetModules();
      expect(loadConfig().KEEP_OLD_PASSWORD_HASHES).toBe(kept);
    });
  });
  describe('trusted proxies', () => {
    const name = 'CLICKSEC_TRUSTED_PROXIES';
    const original = process.env[name];
    afterEach(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
      jest.resetModules();
    });
    it.each([
      ['', 0],
      ['0', 0],
      ['1', 1],
      [' 2 ', 2],
      ['-1', 0],
      ['true', 0],
      ['99', 0],
    ])('with %j are %d', (value, proxies) => {
      process.env[name] = value;
      jest.resetModules();
      expect(loadConfig().TRUSTED_PROXIES).toBe(proxies);
    });
  });
  describe('missing session secret', () => {
    const original = { ...process.env };
    const missing = (env: NodeJS.ProcessEnv) => {
      process.env = { ...original, NODE_ENV: 'production', ...env };
      jest.resetModules();
      return loadConfig().SESSION_SECRET_MISSING;
    };
    afterEach(() => {
      process.env = original;
      jest.resetModules();
    });
    it('is reported when nothing is set', () => {
      expect(missing({ EXPRESS_SESSION_SECRET: undefined })).toBe(true);
      // docker-compose.yml passes an empty value when there is none.
      expect(missing({ EXPRESS_SESSION_SECRET: '' })).toBe(true);
    });
    it('is not reported when the installation has its own', () => {
      expect(missing({ EXPRESS_SESSION_SECRET: 'synthetic' })).toBe(false);
    });
    it('is reported for the value from the source code, in every image', () => {
      for (const HYPERDX_IMAGE of ['hyperdx', 'all-in-one-auth'])
        expect(
          missing({
            EXPRESS_SESSION_SECRET: 'hyperdx is cool 👋',
            HYPERDX_IMAGE,
          }),
        ).toBe(true);
    });
    it('is not reported in development', () => {
      expect(
        missing({ EXPRESS_SESSION_SECRET: '', NODE_ENV: 'development' }),
      ).toBe(false);
    });
  });
  describe('supported fleet configuration capability', () => {
    const names = [
      'CLICKSEC_SUPPORTED_PROFILE',
      'CLICKSEC_EVALUATION_PREVIEW',
      'CLICKSEC_COLLECTION_ENABLED',
      'CLICKSEC_FLEET_CONFIG_ENABLED',
      'CLICKSEC_DETECTION_HISTORY_ENABLED',
      'CLICKSEC_CASE_FINDINGS_ENABLED',
    ];
    const original = names.map(name => process.env[name]);
    afterEach(() => {
      names.forEach((name, i) => {
        if (original[i] === undefined) delete process.env[name];
        else process.env[name] = original[i];
      });
      jest.resetModules();
    });
    it('requires the protected collection installation rather than the reference profile', () => {
      process.env.CLICKSEC_FLEET_CONFIG_ENABLED = 'true';
      for (const [profile, preview, collection] of [
        ['', 'false', 'false'],
        ['single-node', 'false', 'false'],
        ['single-node', 'true', 'false'],
      ]) {
        process.env.CLICKSEC_SUPPORTED_PROFILE = profile;
        process.env.CLICKSEC_EVALUATION_PREVIEW = preview;
        process.env.CLICKSEC_COLLECTION_ENABLED = collection;
        jest.resetModules();
        expect(() => loadConfig()).toThrow(
          'Fleet configuration requires the protected collection profile',
        );
      }
      process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
      process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
      process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
      jest.resetModules();
      expect(loadConfig().FLEET_CONFIG_ENABLED).toBe(true);
    });
    it('requires the protected detection installation for case findings', () => {
      process.env.CLICKSEC_CASE_FINDINGS_ENABLED = 'true';
      process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
      process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
      process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
      process.env.CLICKSEC_DETECTION_HISTORY_ENABLED = 'false';
      expect(() => loadConfig()).toThrow(
        'Case findings require the protected detection profile',
      );
      jest.resetModules();
      process.env.CLICKSEC_DETECTION_HISTORY_ENABLED = 'true';
      expect(Reflect.get(loadConfig(), 'CASE_FINDINGS_ENABLED')).toBe(true);
    });
    it('reports the narrow case scope without enabling the broader reference workspace', () => {
      for (const name of names) delete process.env[name];
      expect(Reflect.get(loadConfig(), 'CASE_MODE')).toBe('full');
      jest.resetModules();
      process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
      expect(Reflect.get(loadConfig(), 'CASE_MODE')).toBe('unavailable');
      jest.resetModules();
      process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
      process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
      process.env.CLICKSEC_DETECTION_HISTORY_ENABLED = 'true';
      process.env.CLICKSEC_CASE_FINDINGS_ENABLED = 'true';
      expect(Reflect.get(loadConfig(), 'CASE_MODE')).toBe('hot-evidence');
    });
    it('requires protected collection for the separate detection-history capability', () => {
      process.env.CLICKSEC_DETECTION_HISTORY_ENABLED = 'true';
      for (const [profile, preview, collection] of [
        ['', 'false', 'false'],
        ['single-node', 'false', 'false'],
        ['single-node', 'true', 'false'],
      ]) {
        process.env.CLICKSEC_SUPPORTED_PROFILE = profile;
        process.env.CLICKSEC_EVALUATION_PREVIEW = preview;
        process.env.CLICKSEC_COLLECTION_ENABLED = collection;
        jest.resetModules();
        expect(() => loadConfig()).toThrow(
          'Detection history requires the protected collection profile',
        );
      }
      process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
      process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
      process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
      jest.resetModules();
      expect(Reflect.get(loadConfig(), 'DETECTION_HISTORY_ENABLED')).toBe(true);
    });
  });

  describe('FRONTEND_REDIRECT_BASE', () => {
    const ORIGINAL_INLINE = process.env.HDX_PREVIEW_INLINE_API;
    const ORIGINAL_FRONTEND_URL = process.env.FRONTEND_URL;

    afterEach(() => {
      // Restore the original env vars so other tests in the suite see the
      // values they expect.
      if (ORIGINAL_INLINE === undefined) {
        delete process.env.HDX_PREVIEW_INLINE_API;
      } else {
        process.env.HDX_PREVIEW_INLINE_API = ORIGINAL_INLINE;
      }
      if (ORIGINAL_FRONTEND_URL === undefined) {
        delete process.env.FRONTEND_URL;
      } else {
        process.env.FRONTEND_URL = ORIGINAL_FRONTEND_URL;
      }
      jest.resetModules();
    });

    it('falls back to FRONTEND_URL when HDX_PREVIEW_INLINE_API is not set', () => {
      delete process.env.HDX_PREVIEW_INLINE_API;
      process.env.FRONTEND_URL = 'https://hyperdx.io';

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.IS_INLINE_API).toBe(false);
        expect(config.FRONTEND_REDIRECT_BASE).toBe('https://hyperdx.io');
        expect(config.FRONTEND_REDIRECT_BASE).toBe(config.FRONTEND_URL);
      });
    });

    it('falls back to FRONTEND_URL when HDX_PREVIEW_INLINE_API is "false"', () => {
      process.env.HDX_PREVIEW_INLINE_API = 'false';
      process.env.FRONTEND_URL = 'https://hyperdx.io';

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.IS_INLINE_API).toBe(false);
        expect(config.FRONTEND_REDIRECT_BASE).toBe('https://hyperdx.io');
      });
    });

    it('emits an empty string (relative redirects) when HDX_PREVIEW_INLINE_API is "true"', () => {
      process.env.HDX_PREVIEW_INLINE_API = 'true';
      process.env.FRONTEND_URL = 'https://private.hyperdx.io';

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.IS_INLINE_API).toBe(true);
        expect(config.FRONTEND_REDIRECT_BASE).toBe('');
        // Sanity check: FRONTEND_URL itself is unchanged so emails/SAML
        // callbacks still have the absolute origin available when needed.
        expect(config.FRONTEND_URL).toBe('https://private.hyperdx.io');
      });
    });
  });

  describe('OIDC', () => {
    const originalIssuer = process.env.OIDC_ISSUER_URL;
    const originalClientId = process.env.OIDC_CLIENT_ID;
    const originalClientSecret = process.env.OIDC_CLIENT_SECRET;
    const originalCallback = process.env.OIDC_CALLBACK_URL;
    const originalBootstrapEmail = process.env.OIDC_BOOTSTRAP_EMAIL;
    const originalProviderName = process.env.OIDC_PROVIDER_NAME;
    const originalAllowInsecure = process.env.OIDC_ALLOW_INSECURE_ISSUER;

    const clearOidcEnvironment = () => {
      delete process.env.OIDC_ISSUER_URL;
      delete process.env.OIDC_CLIENT_ID;
      delete process.env.OIDC_CLIENT_SECRET;
      delete process.env.OIDC_CALLBACK_URL;
      delete process.env.OIDC_BOOTSTRAP_EMAIL;
      delete process.env.OIDC_PROVIDER_NAME;
      delete process.env.OIDC_ALLOW_INSECURE_ISSUER;
    };

    afterEach(() => {
      clearOidcEnvironment();
      if (originalIssuer !== undefined)
        process.env.OIDC_ISSUER_URL = originalIssuer;
      if (originalClientId !== undefined)
        process.env.OIDC_CLIENT_ID = originalClientId;
      if (originalClientSecret !== undefined)
        process.env.OIDC_CLIENT_SECRET = originalClientSecret;
      if (originalCallback !== undefined)
        process.env.OIDC_CALLBACK_URL = originalCallback;
      if (originalBootstrapEmail !== undefined)
        process.env.OIDC_BOOTSTRAP_EMAIL = originalBootstrapEmail;
      if (originalProviderName !== undefined)
        process.env.OIDC_PROVIDER_NAME = originalProviderName;
      if (originalAllowInsecure !== undefined)
        process.env.OIDC_ALLOW_INSECURE_ISSUER = originalAllowInsecure;
      jest.resetModules();
    });

    it('is disabled when no OIDC settings are present', () => {
      clearOidcEnvironment();

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.OIDC_ENABLED).toBe(false);
      });
    });

    it('exposes a complete confidential-client configuration', () => {
      process.env.OIDC_ISSUER_URL = 'https://id.example.com/realms/clicksec';
      process.env.OIDC_CLIENT_ID = 'clicksec';
      process.env.OIDC_CLIENT_SECRET = 'secret';
      process.env.OIDC_CALLBACK_URL =
        'https://clicksec.example.com/api/login/oidc/callback';
      process.env.OIDC_BOOTSTRAP_EMAIL = 'Admin@Example.com';

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.OIDC_ENABLED).toBe(true);
        expect(config.OIDC_PROVIDER_NAME).toBe('Keycloak');
        expect(config.OIDC_BOOTSTRAP_EMAIL).toBe('admin@example.com');
        expect(config.OIDC_ALLOW_INSECURE_ISSUER).toBe(false);
      });
    });

    it('requires an explicit switch before allowing an HTTP issuer', () => {
      process.env.OIDC_ALLOW_INSECURE_ISSUER = 'true';

      jest.isolateModules(() => {
        const config = loadConfig();
        expect(config.OIDC_ALLOW_INSECURE_ISSUER).toBe(true);
      });
    });

    it('fails closed when the OIDC configuration is partial', () => {
      clearOidcEnvironment();
      process.env.OIDC_ISSUER_URL = 'https://id.example.com/realms/clicksec';

      expect(() => {
        jest.isolateModules(() => {
          loadConfig();
        });
      }).toThrow('OIDC configuration is incomplete');
    });
  });
});
