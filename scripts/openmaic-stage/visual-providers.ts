export const IMAGE_PROVIDERS={};
export const VIDEO_PROVIDERS={};
const unavailable=async()=>{throw Error('当前 Mentory 连接没有启用媒体生成。');};
export const testImageConnectivity=unavailable;
export const testVideoConnectivity=unavailable;
export const generateImage=unavailable;
export const generateVideo=unavailable;
