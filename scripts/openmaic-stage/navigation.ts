const exit=()=>window.mentoryStage?.post('classroom-return-gallery');
const router={back:exit,push:exit,replace:exit,prefetch:()=>Promise.resolve(),refresh:()=>{}};
const search=new URLSearchParams();
export const useRouter=()=>router;
export const useSearchParams=()=>search;
