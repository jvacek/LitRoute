import { useCallback, useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import {
  requestLoginCode,
  confirmLoginCode,
  mfaAuthenticate,
  getSession,
  hasPendingFlow,
  getPasskeyLoginOptions,
  passkeyLogin,
  getWebAuthnMfaOptions,
  submitWebAuthnMfa,
  type AllauthError,
  type AllauthResponse,
} from '../lib/allauthApi';
import { apiFetch } from '../api';
import type { components } from '../api/schema';
import { FieldErrors, NonFieldErrors } from '../components/AllauthErrors';
import SocialProviders from '../components/SocialProviders';
import { safeNextPath } from '../lib/safeNextPath';
import { reportError } from '../lib/sentry';
import { useTurnstileGate } from '../lib/useTurnstileGate';
import { inputClass, labelClass, primaryBtn } from '../styles';
import { useAuth } from '../AuthContext';

type Step = 'email' | 'code' | 'mfa';

type Account = components['schemas']['User'];

// @simplewebauthn/browser ships ~20KB gzipped of credential plumbing. The
// vast majority of /accounts/login/ visitors never touch a passkey, so we
// load it on demand instead of pulling it into the Login chunk.
type WebAuthnModule = typeof import('@simplewebauthn/browser');
let webAuthnModulePromise: Promise<WebAuthnModule> | null = null;
function loadWebAuthn(): Promise<WebAuthnModule> {
  if (!webAuthnModulePromise) {
    webAuthnModulePromise = import('@simplewebauthn/browser');
  }
  return webAuthnModulePromise;
}

export default function Login() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { refresh } = useAuth();
  const destination = safeNextPath(searchParams.get('next'), '/profile/');

  const [step, setStep] = useState<Step>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState<AllauthError[]>([]);
  const [loading, setLoading] = useState(false);
  const [mfaHasWebAuthn, setMfaHasWebAuthn] = useState(false);
  const [passkeyHintVisible, setPasskeyHintVisible] = useState(false);
  const conditionalPasskeyStarted = useRef(false);
  const {
    token: turnstileToken,
    widget: turnstileWidget,
    isReady: turnstileReady,
    reset: resetTurnstile,
  } = useTurnstileGate({ onRetry: () => setErrors([]) });

  const checkNameThenRedirect = useCallback(async () => {
    try {
      const resp = await apiFetch('/api/account/');
      if (resp.ok) {
        const me = (await resp.json()) as Account;
        if (!me.name) {
          const next =
            destination !== '/'
              ? `/accounts/signup/?next=${encodeURIComponent(destination)}`
              : '/accounts/signup/';
          navigate(next, { replace: true });
          return;
        }
      }
    } catch {
      // fall through to redirect
    }
    await refresh();
    navigate(destination, { replace: true });
  }, [destination, navigate, refresh]);

  const handleAuthResponse = useCallback(
    (resp: AllauthResponse) => {
      if (resp.status === 200 && resp.meta?.is_authenticated) {
        void checkNameThenRedirect();
        return;
      }
      if (resp.status === 401) {
        if (hasPendingFlow(resp, 'mfa_authenticate')) {
          setErrors([]);
          setCode('');
          setStep('mfa');
          return;
        }
      }
      setErrors(resp.errors ?? [{ message: t('auth.errors.somethingWrong') }]);
    },
    [checkNameThenRedirect, t],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('error')) {
      // Allauth redirects here with ?error=&error_process=login when the OAuth
      // state cookie is lost (SameSite drops, slow flows, mobile webview handoff).
      setErrors([{ message: t('auth.errors.socialLoginFailed') }]);
      params.delete('error');
      params.delete('error_process');
      const qs = params.toString();
      window.history.replaceState(
        {},
        '',
        window.location.pathname + (qs ? `?${qs}` : ''),
      );
    }
    const urlCode = params.get('code');
    if (urlCode) {
      setLoading(true);
      confirmLoginCode(urlCode)
        .then((resp) => handleAuthResponse(resp))
        .catch((err: unknown) => {
          reportError(err, { where: 'Login.confirmCodeFromUrl' });
          setErrors([{ message: t('auth.errors.verifyFailed') }]);
        })
        .finally(() => setLoading(false));
      return;
    }
    getSession().then((resp) => {
      if (resp.meta?.is_authenticated) {
        void checkNameThenRedirect();
      } else if (hasPendingFlow(resp, 'mfa_authenticate')) {
        getWebAuthnMfaOptions().then((r) => {
          if (r.status === 200) setMfaHasWebAuthn(true);
        });
        setStep('mfa');
      } else if (hasPendingFlow(resp, 'login_by_code')) {
        setStep('code');
      }
    });
  }, [checkNameThenRedirect, handleAuthResponse, t]);

  useEffect(() => {
    if (conditionalPasskeyStarted.current) return;
    conditionalPasskeyStarted.current = true;

    async function startConditionalPasskey() {
      // Check conditional mediation availability with the native API before
      // pulling in the @simplewebauthn/browser bundle — keeps non-passkey
      // users from downloading it.
      if (
        !window.PublicKeyCredential?.isConditionalMediationAvailable ||
        !(await window.PublicKeyCredential.isConditionalMediationAvailable())
      )
        return;
      setPasskeyHintVisible(true);
      try {
        const { startAuthentication } = await loadWebAuthn();
        const options = await getPasskeyLoginOptions();
        const credential = await startAuthentication({
          optionsJSON: options,
          useBrowserAutofill: true,
        });
        handleAuthResponse(await passkeyLogin(credential));
      } catch {
        // dismissed, timed out, or no passkey — fall through to email flow
      }
    }

    void startConditionalPasskey();
    return () => {
      // Only cancel if the module was actually loaded — otherwise there's
      // no ceremony in flight to abort.
      webAuthnModulePromise?.then(({ WebAuthnAbortService }) =>
        WebAuthnAbortService.cancelCeremony(),
      );
    };
  }, [handleAuthResponse]);

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    webAuthnModulePromise?.then(({ WebAuthnAbortService }) =>
      WebAuthnAbortService.cancelCeremony(),
    );
    setErrors([]);
    if (!turnstileReady) {
      setErrors([{ message: t('common.captcha.pending') }]);
      return;
    }
    setLoading(true);
    try {
      const result = await requestLoginCode(email, turnstileToken);
      if (result.ok) {
        setStep('code');
      } else {
        setErrors([{ message: result.detail ?? t('auth.errors.sendFailed') }]);
        if (result.detail?.toLowerCase().includes('captcha')) {
          resetTurnstile();
        }
      }
    } finally {
      setLoading(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setErrors([]);
    setLoading(true);
    try {
      handleAuthResponse(await confirmLoginCode(code));
    } finally {
      setLoading(false);
    }
  }

  async function submitMfa(e: React.FormEvent) {
    e.preventDefault();
    setErrors([]);
    setLoading(true);
    try {
      handleAuthResponse(await mfaAuthenticate(code));
    } finally {
      setLoading(false);
    }
  }

  if (step === 'mfa') {
    return (
      <main className="mx-4 mt-16 max-w-md rounded-card border border-char/10 bg-white px-8 py-10 shadow-sm sm:mx-auto">
        <h1 className="font-heading mb-1 text-2xl font-bold text-char">
          {t('common.twoFactorAuth')}
        </h1>
        <p className="mb-6 text-sm text-char/60">{t('auth.mfa.description')}</p>
        <NonFieldErrors errors={errors} />
        {mfaHasWebAuthn && (
          <div className="mb-5">
            <button
              type="button"
              disabled={loading}
              className={primaryBtn}
              onClick={async () => {
                setErrors([]);
                setLoading(true);
                try {
                  const { startAuthentication } = await loadWebAuthn();
                  const optResp = await getWebAuthnMfaOptions();
                  const credential = await startAuthentication({
                    optionsJSON: (
                      optResp as unknown as {
                        data: {
                          request_options: {
                            publicKey: Parameters<
                              typeof startAuthentication
                            >[0]['optionsJSON'];
                          };
                        };
                      }
                    ).data.request_options.publicKey,
                  });
                  handleAuthResponse(await submitWebAuthnMfa(credential));
                } catch {
                  setErrors([{ message: t('auth.errors.passkeyMfaFailed') }]);
                } finally {
                  setLoading(false);
                }
              }}
            >
              {loading
                ? `${t('common.verifying')}…`
                : t('auth.mfa.passkey.default')}
            </button>
            <p className="mt-4 text-center text-sm text-char/50">
              {t('common.or')}
            </p>
          </div>
        )}
        <form onSubmit={submitMfa} className="space-y-5">
          <div>
            <label htmlFor="mfa-code" className={labelClass}>
              {t('auth.mfa.codeLabel')}
            </label>
            <input
              id="mfa-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="123456"
              required
              className={`${inputClass} text-center tracking-widest`}
            />
            <FieldErrors param="code" errors={errors} />
          </div>
          <button type="submit" disabled={loading} className={primaryBtn}>
            {loading
              ? `${t('common.verifying')}…`
              : t('auth.mfa.submit.default')}
          </button>
        </form>
      </main>
    );
  }

  if (step === 'code') {
    return (
      <main className="mx-4 mt-16 max-w-md rounded-card border border-char/10 bg-white px-8 py-10 shadow-sm sm:mx-auto">
        <h1 className="font-heading mb-1 text-2xl font-bold text-char">
          {t('auth.code.title')}
        </h1>
        <p className="mb-6 text-sm text-char/60">
          <Trans
            i18nKey="auth.code.description"
            values={{ email: email || t('auth.code.inboxFallback') }}
            components={{ strong: <strong /> }}
          />
        </p>
        <form onSubmit={submitCode} className="space-y-5">
          <NonFieldErrors errors={errors} />
          <div>
            <label htmlFor="code" className={labelClass}>
              {t('auth.code.codeLabel')}
            </label>
            <input
              id="code"
              type="text"
              inputMode="text"
              autoComplete="one-time-code"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="XXXX-XXXX"
              required
              className={`${inputClass} text-center tracking-widest`}
            />
            <FieldErrors param="code" errors={errors} />
          </div>
          <button type="submit" disabled={loading} className={primaryBtn}>
            {loading
              ? `${t('common.signingIn')}…`
              : t('auth.code.submit.default')}
          </button>
        </form>
        {/* Sibling of <form>, not inside it: keeps React from reusing this
            DOM node as the email step's submit <button> via position-based
            reconciliation, which would silently flip type="button" →
            type="submit" mid-click and trigger an unwanted form submit. */}
        <button
          type="button"
          onClick={() => {
            setStep('email');
            setCode('');
            setErrors([]);
          }}
          className="mt-5 w-full text-sm text-char/50 hover:text-char"
        >
          ← {t('auth.code.differentEmail')}
        </button>
      </main>
    );
  }

  return (
    <main className="mx-4 mt-16 max-w-md rounded-card border border-char/10 bg-white px-8 py-10 shadow-sm sm:mx-auto">
      <h1 className="font-heading mb-2 text-2xl font-bold text-char">
        {t('auth.email.title')}
      </h1>
      <p className="mb-6 text-sm text-char/60">{t('auth.email.description')}</p>
      <form onSubmit={sendCode} className="space-y-5">
        <NonFieldErrors errors={errors} />
        <div>
          <label htmlFor="email" className={labelClass}>
            {t('auth.email.emailLabel')}
          </label>
          <input
            id="email"
            type="email"
            autoComplete="username webauthn"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className={inputClass}
          />
          <FieldErrors param="email" errors={errors} />
          {passkeyHintVisible && (
            <p className="mt-1.5 text-xs text-char/50">
              {t('auth.email.passkeyHint')}
            </p>
          )}
        </div>
        {turnstileWidget}
        <button type="submit" disabled={loading} className={primaryBtn}>
          {loading
            ? `${t('auth.email.submit.loading')}…`
            : t('auth.email.submit.default')}
        </button>
      </form>
      <SocialProviders callbackUrl="/accounts/login/" />
    </main>
  );
}
