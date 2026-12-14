"use client";

import { useMemo } from "react";
import { DEFAULT_MODELS, PROVIDER_NAMES, type Provider } from "@/lib/llm/types";

import {AVAILABLE_MODELS,type AvailableModel} from "@/lib/llm/catalog";
export type {AvailableModel} from "@/lib/llm/catalog";
export function useModels() {
  const models = useMemo(() => AVAILABLE_MODELS, []);

  const modelsByProvider = useMemo(() => {
    const grouped: Record<Provider, AvailableModel[]> = {
      openai: [],
      anthropic: [],
      google: [],
      ollama: [],
      custom: [],
    };

    for (const model of models) {
      grouped[model.provider].push(model);
    }

    return grouped;
  }, [models]);

  const getModelById = (id: string): AvailableModel | undefined => {
    return models.find((m) => m.id === id);
  };

  const getModelByModelString = (modelString: string): AvailableModel | undefined => {
    return models.find((m) => m.model === modelString);
  };

  return {
    models,
    modelsByProvider,
    getModelById,
    getModelByModelString,
    defaultModels: DEFAULT_MODELS,
    providerNames: PROVIDER_NAMES,
  };
}
