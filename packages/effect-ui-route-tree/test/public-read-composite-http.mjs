import { checkHttp } from "./public-read-composite-http.mts";

await checkHttp(await import("../dist/.public-key-recipe/survey-previews.mts"));
