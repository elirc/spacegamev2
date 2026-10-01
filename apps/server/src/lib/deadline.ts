export async function withDeadline<T>(work: Promise<T>, ms = 2500): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Dependency operation timed out")), ms);
    })]);
  } finally { clearTimeout(timer!); }
}
