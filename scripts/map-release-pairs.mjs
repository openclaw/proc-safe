// Keep registry verification bounded without enlarging the 90-minute release ceiling.
export async function mapReleasePairs(values, operation) {
  const output = [];
  for (let offset = 0; offset < values.length; offset += 2) {
    const batch = values.slice(offset, offset + 2);
    const pending = new Array(batch.length);
    try {
      batch.forEach((value, index) => { pending[index] = operation(value, index, batch); });
    } catch (error) {
      // A synchronous startup failure can leave its sibling running.
      await Promise.allSettled(pending);
      throw error;
    }
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      output.push(result.value);
    }
  }
  return output;
}
