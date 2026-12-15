import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

const reasoningLevels = new Map<string, string | Msg>([
  ["Default", msg({ context: "marks the default option" })`Default`],
  ["None", msg({ context: "reasoning level" })`None`],
  ["Off", msg({ context: "reasoning level" })`Off`],
  ["Minimal", msg({ context: "reasoning level" })`Minimal`],
  ["Low", msg({ context: "reasoning level" })`Low`],
  ["Medium", msg({ context: "reasoning level" })`Medium`],
  ["High", msg({ context: "reasoning level" })`High`],
  ["Extra High", msg({ context: "reasoning level" })`Extra High`],
  ["Max", msg({ context: "reasoning level" })`Max`],
  ["Ultra", msg({ context: "reasoning level" })`Ultra`],
  ["persistent", msg({ context: "reasoning level" })`persistent`],
]);

function optionName(descriptor: ProviderOptionDescriptor, resolve: MessageResolver) {
  const { id, label } = descriptor;
  if (isReasoningControl(descriptor)) {
    if (label === "Reasoning") return resolve(msg({ context: "model option name" })`Reasoning`);
    if (label === "Thinking Level")
      return resolve(msg({ context: "model option name" })`Thinking Level`);
    if (label === "Thinking") return resolve(msg({ context: "model option name" })`Thinking`);
    if (label === "Reasoning effort") return resolve(msg("Reasoning effort"));
  }
  if (id === "cyberAccessProgram" && label === "Cyber Access") {
    return resolve(msg({ context: "model option name" })`Cyber Access`);
  }
  if (id === "serviceTier" && label === "Service Tier") {
    return resolve(msg({ context: "model option name" })`Service Tier`);
  }
  if (id === "fastMode" && label === "Fast Mode") {
    return resolve(msg({ context: "model option name" })`Fast Mode`);
  }
  return label;
}

export function localizeModelTrait(
  descriptor: ProviderOptionDescriptor,
  resolve: MessageResolver,
): ProviderOptionDescriptor {
  const label = optionName(descriptor, resolve);
  if (descriptor.type === "boolean") return { ...descriptor, label };
  const reasoning = isReasoningControl(descriptor);
  if (!reasoning && descriptor.id !== "cyberAccessProgram" && descriptor.id !== "serviceTier") {
    return descriptor;
  }
  const options = descriptor.options.map((choice) => {
    if (reasoning) {
      // Some drivers use the raw option id as the label.
      const name =
        choice.label === choice.id
          ? choice.id === "xhigh"
            ? "Extra High"
            : choice.id.replace(/^./, (c) => c.toUpperCase())
          : choice.label;
      const level = reasoningLevels.get(choice.label) ?? reasoningLevels.get(name);
      if (!level) return choice;
      const translated = resolve(level);
      return translated === name ? choice : { ...choice, label: translated };
    }
    if (descriptor.id === "cyberAccessProgram") {
      return choice.id === "standard" && choice.label === "Standard"
        ? { ...choice, label: resolve(msg({ context: "cyber access program" })`Standard`) }
        : choice;
    }
    if (choice.label === "Standard") {
      return { ...choice, label: resolve(msg({ context: "model speed tier" })`Standard`) };
    }
    if (choice.label === "Fast" && (choice.id === "fast" || choice.id === "priority")) {
      return { ...choice, label: resolve(msg({ context: "model speed tier" })`Fast`) };
    }
    if (choice.label === "Ultrafast" && choice.id === "ultrafast") {
      return {
        ...choice,
        label: resolve(msg({ context: "model speed tier" })`Ultrafast`),
        ...(choice.description === "Even faster, more expensive"
          ? { description: resolve(msg("Even faster, more expensive")) }
          : {}),
      };
    }
    return choice;
  });
  return { ...descriptor, label, options };
}
