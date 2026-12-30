import type { Router } from "@effect/ui";
import { redirect } from "./present.js";

type PrintableTarget<U extends Router.Routes> = (
  U extends unknown ? (target: U["Type"]) => void : never
) extends (target: infer T) => void
  ? T
  : never;

/** Print a typed target with the owning Effect UI codec, including its scoped base. */
export const redirectTo = <U extends Router.Routes>(
  routes: U,
  route: NoInfer<PrintableTarget<U>>,
) => redirect(routes.print(route));
