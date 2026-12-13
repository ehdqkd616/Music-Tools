// 파형 그리기용 피크 — 원본 시간축 기준으로 버킷마다 [최소, 최대]를 교대로 저장한다.

export function computePeaks(channels: Float32Array[], sampleRate: number, perSecond = 100): Float32Array {
  const length = channels[0]?.length ?? 0;
  const bucket = sampleRate / perSecond;
  const count = Math.ceil(length / bucket);
  const peaks = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * bucket);
    const to = Math.min(length, Math.floor((i + 1) * bucket));
    let min = 0;
    let max = 0;
    for (const data of channels) {
      for (let j = from; j < to; j++) {
        const v = data[j];
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    peaks[i * 2] = min;
    peaks[i * 2 + 1] = max;
  }
  return peaks;
}

/** 원본 시간 [from, to) 구간의 [최소, 최대]. */
export function peakRange(peaks: Float32Array, perSecond: number, from: number, to: number): [number, number] {
  const count = peaks.length / 2;
  const a = Math.max(0, Math.floor(from * perSecond));
  const b = Math.min(count, Math.max(a + 1, Math.ceil(to * perSecond)));
  let min = 0;
  let max = 0;
  for (let i = a; i < b; i++) {
    if (peaks[i * 2] < min) min = peaks[i * 2];
    if (peaks[i * 2 + 1] > max) max = peaks[i * 2 + 1];
  }
  return [min, max];
}
