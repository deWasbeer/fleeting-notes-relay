// Lint with the official Obsidian plugin rules (the same set the community-directory review
// uses) plus typescript-eslint's type-checked recommended rules.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import tseslint from "typescript-eslint";

export default defineConfig([
	// Build output, Node build/test scripts and the test mock are not plugin code.
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "test/**"]),
	...obsidianmd.configs.recommended,
	{
		files: ["src/**/*.ts"],
		extends: [tseslint.configs.recommendedTypeChecked],
	},
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs"],
				},
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
]);
