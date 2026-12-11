// The embedded Stage uses the room-scoped Mentory model bridge.
export const PROVIDERS={};
export const MONO_LOGO_PROVIDERS=new Set();
export const getAllModels=()=>[];
export const getProvider=()=>undefined;
export const getModelInfo=()=>undefined;
export const isProviderKeyRequired=()=>true;
export function getModel(){throw Error('请选择 Mentory 中已连接的模型。');}
