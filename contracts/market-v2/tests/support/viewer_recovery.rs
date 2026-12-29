// Opt-in offline interop with the separately built Google/CKD experiment.
// This process owns a disposable sandbox. The client can never select a target or method.
use super::{await_final, payment_operator, published_fixture, transact_final};
use near_sdk::Gas;
use near_workspaces::operations::Function;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[tokio::test]
#[ignore = "requires the local recovery lab, its prover and Chromium"]
async fn google_card_recovery() -> anyhow::Result<()> {
    rehearsal(None).await
}

#[tokio::test]
#[ignore = "requires two local provers, the recovery lab and Chromium"]
async fn google_viewer_cohort() -> anyhow::Result<()> {
    let users = std::env::var("YOUTICK_RECOVERY_USERS")
        .unwrap_or_else(|_| "100".into())
        .parse::<usize>()?;
    anyhow::ensure!(matches!(users, 4 | 100));
    rehearsal(Some(users)).await
}

async fn rehearsal(users: Option<usize>) -> anyhow::Result<()> {
    let lab = std::env::var("YOUTICK_RECOVERY_LAB")?;
    let (worker, market, bridge, relay, _, _) = published_fixture().await?;
    let operator = payment_operator(&worker)?;
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var("PATH")?)
        .env("RAYON_NUM_THREADS", "1")
        .arg("../../apps/web/scripts/viewer-recovery/check.mjs")
        .arg(lab)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut exchange = |value: Value| -> anyhow::Result<Value> {
        writeln!(input, "{value}")?;
        input.flush()?;
        let line = lines
            .next()
            .ok_or_else(|| anyhow::anyhow!("local client stopped"))??;
        anyhow::ensure!(line.len() < 16384);
        Ok(serde_json::from_str(&line)?)
    };
    if let Some(users) = users {
        let size = users.min(10);
        let snapshot = async |stage: &str, ids: &[Value]| -> anyhow::Result<Value> {
            let tickets: Vec<Value> = market
                .view("get_tickets")
                .args_json(json!({"ticket_ids": ids}))
                .await?
                .json()?;
            anyhow::ensure!(
                tickets.len() == ids.len()
                    && tickets
                        .iter()
                        .zip(ids)
                        .all(|(ticket, id)| ticket["ticket_id"] == *id)
            );
            let publication: Value = market
                .view("get_publication")
                .args_json(json!({"publication_id":"job-settle"}))
                .await?
                .json()?;
            let reserve: Value = market.view("get_storage_reserve_status").await?.json()?;
            Ok(
                json!({"stage":stage, "tickets":tickets, "publication":publication, "reserve":reserve}),
            )
        };
        let batch = async |signer: &near_workspaces::Account,
                           method: &str,
                           args: Vec<Value>|
               -> anyhow::Result<()> {
            anyhow::ensure!(args.len() == size);
            let mut tx = signer.batch(market.id());
            for arg in args {
                tx = tx.call(Function::new(method).gas(Gas::from_tgas(25)).args_json(arg));
            }
            await_final(&worker, tx.transact_async().await?)
                .await?
                .into_result()?;
            Ok(())
        };
        let mut next = json!({"stage":"enroll", "market":market.id(), "users":users});
        let mut all_ids = Vec::new();
        for start in (0..users).step_by(size) {
            let orders: Vec<Value> = serde_json::from_value(exchange(next)?)?;
            let ids: Vec<_> = orders
                .iter()
                .map(|order| order["ticket_id"].clone())
                .collect();
            let args = orders.iter().enumerate().map(|(i, order)| json!({
                "ticket_public_key":order["ticket_public_key"], "publication_id":"job-settle",
                "device":order["device"], "payment_reference_hmac":format!("{:064x}",start+i+1),
                "gross_minor":"500", "currency":"USD"
            })).collect();
            batch(&operator, "issue_card_ticket", args).await?;
            next = snapshot("issued", &ids).await?;
            all_ids.extend(ids);
        }
        for ids in all_ids.chunks(size) {
            let mut refreshed = Vec::new();
            for _ in ids {
                let id = exchange(next)?;
                anyhow::ensure!(ids.contains(&id) && !refreshed.contains(&id));
                next = snapshot("refresh", std::slice::from_ref(&id)).await?;
                refreshed.push(id);
            }
            let links: Vec<Value> = serde_json::from_value(exchange(next)?)?;
            anyhow::ensure!(links
                .iter()
                .zip(ids)
                .all(|(link, id)| link["ticket_id"] == *id));
            batch(&relay, "add_device", links).await?;
            anyhow::ensure!(exchange(snapshot("linked", ids).await?)? == "watch");
            batch(
                &bridge,
                "mark_watched",
                ids.iter().map(|id| json!({"ticket_id":id})).collect(),
            )
            .await?;
            anyhow::ensure!(exchange(snapshot("watched", ids).await?)? == "play");
            batch(
                &operator,
                "void_card_ticket",
                ids.iter()
                    .map(|id| json!({"ticket_id":id,"reason":"refund"}))
                    .collect(),
            )
            .await?;
            next = snapshot("voided", ids).await?;
        }
        anyhow::ensure!(exchange(next)? == "denied");
        anyhow::ensure!(child.wait()?.success());
        return Ok(());
    }
    let enrollment = exchange(json!({"stage":"enroll","market":market.id()}))?;
    let issued: Value = transact_final(
        &worker,
        operator
            .call(market.id(), "issue_card_ticket")
            .gas(Gas::from_tgas(20))
            .args_json(json!({
                "ticket_public_key": enrollment["ticket_public_key"], "publication_id":"job-settle",
                "device":enrollment["device"], "payment_reference_hmac":"9".repeat(64),
                "gross_minor":"500","currency":"USD"
            })),
    )
    .await?
    .into_result()?
    .json()?;
    let id = &issued["ticket_id"];
    anyhow::ensure!(
        id.is_string() && issued["ticket_public_key"] == enrollment["ticket_public_key"]
    );
    let snapshot = async |stage: &str| -> anyhow::Result<Value> {
        let ticket: Value = market
            .view("get_ticket")
            .args_json(json!({"ticket_id":id}))
            .await?
            .json()?;
        let publication: Value = market
            .view("get_publication")
            .args_json(json!({"publication_id":"job-settle"}))
            .await?
            .json()?;
        let reserve: Value = market.view("get_storage_reserve_status").await?.json()?;
        Ok(json!({"stage":stage,"ticket":ticket,"publication":publication,"reserve":reserve}))
    };
    anyhow::ensure!(exchange(snapshot("recover").await?)? == "refresh");
    let link = exchange(snapshot("refresh").await?)?;
    anyhow::ensure!(
        link["ticket_id"] == *id
            && link["session_public_key"] != issued["devices"][0]["session_public_key"]
    );
    transact_final(
        &worker,
        relay
            .call(market.id(), "add_device")
            .gas(Gas::from_tgas(30))
            .args_json(link.clone()),
    )
    .await?
    .into_result()?;
    let linked = snapshot("linked").await?;
    anyhow::ensure!(linked["ticket"]["devices"]
        .as_array()
        .is_some_and(|list| list.len() == 2));
    anyhow::ensure!(exchange(linked)? == "watch");
    transact_final(
        &worker,
        bridge
            .call(market.id(), "mark_watched")
            .gas(Gas::from_tgas(100))
            .args_json(json!({"ticket_id":id})),
    )
    .await?
    .into_result()?;
    anyhow::ensure!(exchange(snapshot("watched").await?)? == "play");
    transact_final(
        &worker,
        operator
            .call(market.id(), "void_card_ticket")
            .gas(Gas::from_tgas(20))
            .args_json(json!({"ticket_id":id,"reason":"refund"})),
    )
    .await?
    .into_result()?;
    let voided = snapshot("voided").await?;
    anyhow::ensure!(
        voided["ticket"]["status"] == "voided" && voided["ticket"]["devices"] == json!([])
    );
    anyhow::ensure!(exchange(voided)? == "denied");
    anyhow::ensure!(child.wait()?.success());
    // The link authorization must not restore a voided ticket.
    let replay = relay
        .call(market.id(), "add_device")
        .args_json(link)
        .transact()
        .await?;
    anyhow::ensure!(
        replay.is_failure()
            && format!("{:?}", replay.failures()).contains("Ticket is not playable")
    );
    Ok(())
}
