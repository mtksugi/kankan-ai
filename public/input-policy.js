// Posting limits apply to the saved theme and every provider receiving it.
export const maxTitleChars = 128;
export const maxTextChars = 100_000;
export const maxArticles = 8;
export const maxImages = 4;
export const maxImageMiB = 8;
export const maxImageBytes = maxImageMiB * 1024 ** 2;

export const imageExtensions = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
});
export const imageTypes = Object.freeze(Object.keys(imageExtensions));
export const inputErrors = Object.freeze({
  articles: `記事は${maxArticles}件までです。`,
  images: `画像は${maxImages}枚までです。`,
  imageSize: `画像は合計${maxImageMiB} MiBまでです。`,
  imageType: `対応画像は${imageTypes.map(type => type.slice(6).toUpperCase()).join('・')}です。`,
});
