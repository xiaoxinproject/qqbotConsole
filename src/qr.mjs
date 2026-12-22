/**
 * 二维码渲染：把绑定 / 分享链接转成 PNG data URL，交给前端展示。
 */
import QRCode from 'qrcode';

const DEFAULT_OPTIONS = {
  width: 360,
  margin: 1,
  errorCorrectionLevel: 'M',
  color: { dark: '#111827', light: '#ffffff' },
};

/**
 * @param {string} text 待编码内容
 * @param {object} [options] 覆盖默认的 qrcode 选项
 * @returns {Promise<string>} `data:image/png;base64,...`
 */
export async function toDataUrl(text, options = {}) {
  if (!text || typeof text !== 'string') {
    throw new TypeError('toDataUrl 需要一个非空字符串');
  }
  return QRCode.toDataURL(text, { ...DEFAULT_OPTIONS, ...options });
}