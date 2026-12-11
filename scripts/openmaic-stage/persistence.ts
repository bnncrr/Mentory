// Native autosave keeps an in-frame draft. Publication is an explicit host operation.
export const LIBRARY_CHANGED_EVENT='openmaic:library-changed';
export const saveStageDataIncremental=async()=>({failedChanges:[]});
export const saveStageData=async()=>true;
export const writeStageChangesForUnload=()=>({sent:[],deferred:[],settled:Promise.resolve(true)});
export const loadStageData=async()=>null;
export const loadCourseCover=async()=>null;
export const revokeThumbnailSlideMediaUrls=()=>{};
