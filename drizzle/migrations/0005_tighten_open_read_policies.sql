DROP POLICY IF EXISTS "authenticated read likes" ON public.article_likes;

DROP POLICY IF EXISTS "adr_docs readable by authenticated" ON public.adr_docs;

DROP POLICY IF EXISTS "Personalities readable to authenticated" ON public.moderator_personalities;
CREATE POLICY "Users read shared or own personalities" ON public.moderator_personalities
  FOR SELECT TO authenticated
  USING (org_id IS NULL OR created_by = (select auth.uid()));

DROP POLICY IF EXISTS "ai_models readable by authenticated" ON public.ai_models;
CREATE POLICY "Users read active ai_models" ON public.ai_models
  FOR SELECT TO authenticated
  USING (active = true);

DROP POLICY IF EXISTS "Authenticated users can read experiments" ON public.experiments;
CREATE POLICY "Users read active experiments" ON public.experiments
  FOR SELECT TO authenticated
  USING (is_active = true);