// An explicit installation opt-in; normal core storage protections stay active.
export const evaluationPreviewEnabled = () =>
  process.env.CLICKSEC_SUPPORTED_PROFILE === 'single-node' &&
  process.env.CLICKSEC_EVALUATION_PREVIEW === 'true';
