// Loaded with `node --import` before anything else, so Sentry can instrument the AI SDK.
import * as Sentry from '@sentry/nestjs';

Sentry.init({
  dsn: process.env.SENTRY_DSN, // unset = Sentry off
  environment: process.env.SENTRY_ENVIRONMENT ?? 'local',
  tracesSampleRate: 1.0,
  // Prompts and answers go to Sentry. Fine here: every transaction and policy is fictional.
  integrations: [Sentry.vercelAIIntegration({ recordInputs: true, recordOutputs: true })],
  // Continue one trace across the orchestrator and agent nodes, and only there (not to the LLM API).
  tracePropagationTargets: [
    process.env.ORCHESTRATOR_URL,
    ...(process.env.REMOTE_NODES ?? '').split(',').map((pair) => pair.split('=')[1]),
  ].filter((url): url is string => Boolean(url)),
});
