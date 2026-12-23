/** AsyncGenerator.return queues behind next. Cancel its owned operation before queuing return. */
export function cancellableStream<T>(
  generator: AsyncGenerator<T>,
  cancel: () => void,
): AsyncGenerator<T> & AsyncDisposable {
  let settled = false;
  let cancelRequested = false;
  const requestCancel = () => {
    if (settled || cancelRequested) return;
    cancelRequested = true;
    cancel();
  };
  return {
    async next(value) {
      try {
        const result = await generator.next(value);
        if (result.done) settled = true;
        return result;
      } catch (error) {
        settled = true;
        throw error;
      }
    },
    return(value) {
      requestCancel();
      return generator.return(value);
    },
    throw(error) {
      requestCancel();
      return generator.throw(error);
    },
    async [Symbol.asyncDispose]() {
      await this.return(undefined);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
