export const assertPipelineId = (id: string) => {
  if (
    id.length < 1 ||
    id.length > 64 ||
    ![...id].every(
      character =>
        (character >= 'a' && character <= 'z') ||
        (character >= '0' && character <= '9') ||
        character === '-',
    )
  ) {
    throw new Error('Pipeline id is not render-safe');
  }
};
