import { headers } from "next/headers";
import { MyWorks } from "../../components/my-works";
import { TRASH_ACCESS_HEADER } from "../../lib/project-trash-access";

export default async function StudioPage() {
  const access = (await headers()).get(TRASH_ACCESS_HEADER);
  return <MyWorks trashAccess={access === "admin" || access === "personal" ? access : "denied"} />;
}
