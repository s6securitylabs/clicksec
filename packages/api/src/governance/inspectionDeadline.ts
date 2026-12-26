function expired(): never {
  throw new Error('Archive protection inspection exceeded its deadline');
}

/** Bounds read-only observations, including the final response and metadata reads. */
export async function withinInspectionDeadline<T>(
  deadline: number,
  observe: () => Promise<T>,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) expired();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error('Archive protection inspection exceeded its deadline'),
        ),
      remaining,
    );
  });
  try {
    const observed = await Promise.race([observe(), timeout]);
    if (Date.now() >= deadline) expired();
    return observed;
  } finally {
    clearTimeout(timer);
  }
}
